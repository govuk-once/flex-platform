import {
  type AttributeValue,
  ConditionalCheckFailedException,
  DynamoDBClient,
} from "@aws-sdk/client-dynamodb";
import { describe, expect, it } from "vitest";

import {
  COMMIT,
  RELEASE_ID,
  REQUEST,
  REQUESTED_AT,
  SHA256,
  VERSION,
  VERSION_ID,
} from "../test/release-fixtures.ts";
import { type Answer, answering } from "../test/stub-aws.ts";
import {
  createLiveVersionFinder,
  createReleaseTable,
  recordOf,
} from "./release-table.ts";

const TABLE = "shared-releases";

const KEY = { environment: "development", domain: "example", id: RELEASE_ID };

const ITEM_KEY = {
  target: { S: "development/example" },
  id: { S: RELEASE_ID },
};

const ITEM: Record<string, AttributeValue> = {
  ...ITEM_KEY,
  environment: { S: "development" },
  domain: { S: "example" },
  version: { S: VERSION },
  sha256: { S: SHA256 },
  versionId: { S: VERSION_ID },
  runId: { S: "12345678901" },
  commit: { S: COMMIT },
  status: { S: "queued" },
  requestedAt: { N: String(REQUESTED_AT) },
  updatedAt: { N: String(REQUESTED_AT) },
  attempts: { N: "0" },
};

function setUp(answer: Answer = () => ({})) {
  const client = new DynamoDBClient({ region: "eu-west-2" });
  const sent = answering(client, answer);
  return { table: createReleaseTable(client, TABLE), sent };
}

function conditionFailed(
  item?: Record<string, AttributeValue>,
): ConditionalCheckFailedException {
  return new ConditionalCheckFailedException({
    message: "SYNTHETIC",
    $metadata: {},
    ...(item !== undefined && { Item: item }),
  });
}

describe("createReleaseTable", () => {
  it("records a release as queued, under its domain in its environment, never over another", async () => {
    const { table, sent } = setUp();

    await table.create(RELEASE_ID, REQUEST, REQUESTED_AT);

    expect(sent).toEqual([
      {
        command: "PutItemCommand",
        input: {
          TableName: TABLE,
          Item: ITEM,
          ConditionExpression: "attribute_not_exists(id)",
          ReturnValuesOnConditionCheckFailure: "ALL_OLD",
        },
      },
    ]);
  });

  // The SDK sends a write again when its answer is lost.
  it("takes a release it finds already recorded, just as asked, as recorded", async () => {
    const { table } = setUp(() => {
      throw conditionFailed(ITEM);
    });

    await expect(
      table.create(RELEASE_ID, REQUEST, REQUESTED_AT),
    ).resolves.toBeUndefined();
  });

  it.each([
    ["for another bundle", { ...ITEM, sha256: { S: "0".repeat(64) } }],
    ["and claimed since", { ...ITEM, status: { S: "releasing" } }],
    ["and not answered with", undefined],
  ])("refuses an ID already recorded %s", async (_what, item) => {
    const { table } = setUp(() => {
      throw conditionFailed(item);
    });

    await expect(
      table.create(RELEASE_ID, REQUEST, REQUESTED_AT),
    ).rejects.toThrow(ConditionalCheckFailedException);
  });

  it("records a request that named no run or commit without them", async () => {
    const { table, sent } = setUp();
    await table.create(
      RELEASE_ID,
      { ...REQUEST, runId: undefined, commit: undefined },
      REQUESTED_AT,
    );

    expect(sent[0]?.input).not.toHaveProperty("Item.runId");
    expect(sent[0]?.input).not.toHaveProperty("Item.commit");
  });

  it("reads a release consistently, and is undefined for none", async () => {
    let item: unknown = ITEM;
    const { table, sent } = setUp(() => ({ Item: item }));

    expect(await table.get(KEY)).toEqual({
      ...REQUEST,
      id: RELEASE_ID,
      status: "queued",
      requestedAt: REQUESTED_AT,
      updatedAt: REQUESTED_AT,
      attempts: 0,
    });
    item = undefined;
    expect(await table.get(KEY)).toBeUndefined();
    expect(sent[0]).toEqual({
      command: "GetItemCommand",
      input: { TableName: TABLE, Key: ITEM_KEY, ConsistentRead: true },
    });
  });

  it("claims a release for another attempt unless it is final", async () => {
    const { table, sent } = setUp();

    await expect(table.claim(KEY, 1000)).resolves.toBe(true);
    expect(sent[0]).toMatchObject({
      command: "UpdateItemCommand",
      input: {
        Key: ITEM_KEY,
        UpdateExpression:
          "SET #status = :releasing, #updatedAt = :now ADD #attempts :one REMOVE #step, #reason",
        ConditionExpression:
          "#status IN (:queued, :releasing, :failed, :abandoned)",
        ExpressionAttributeValues: { ":now": { N: "1000" } },
      },
    });
  });

  it("is false for a release it can't claim, and throws anything else", async () => {
    let error: Error = conditionFailed();
    const { table } = setUp(() => {
      throw error;
    });

    await expect(table.claim(KEY, 1000)).resolves.toBe(false);
    error = new TypeError("SYNTHETIC");
    await expect(table.claim(KEY, 1000)).rejects.toThrow(TypeError);
  });

  // Lambda says what is released, so that is recorded over whatever another writer left.
  it("says which step an attempt is on, only while the release is releasing", async () => {
    const { table, sent } = setUp();

    await expect(table.progress(KEY, "check-scan", 2500)).resolves.toBe(true);

    expect(sent[0]?.input).toEqual({
      TableName: TABLE,
      Key: ITEM_KEY,
      UpdateExpression: "SET #step = :step, #updatedAt = :now",
      ConditionExpression: "#status = :releasing",
      ExpressionAttributeNames: {
        "#status": "status",
        "#step": "step",
        "#updatedAt": "updatedAt",
      },
      ExpressionAttributeValues: {
        ":step": { S: "check-scan" },
        ":releasing": { S: "releasing" },
        ":now": { N: "2500" },
      },
    });
  });

  // Another writer recorded an outcome since, which a step never goes over.
  it("is false for a step it can't record, and throws anything else", async () => {
    await expect(
      setUp(() => {
        throw conditionFailed();
      }).table.progress(KEY, "check-scan", 2500),
    ).resolves.toBe(false);
    await expect(
      setUp(() => {
        throw new TypeError("SYNTHETIC");
      }).table.progress(KEY, "check-scan", 2500),
    ).rejects.toThrow(TypeError);
  });

  it("records a release as released over anything but released", async () => {
    const { table, sent } = setUp();

    await table.finish(
      KEY,
      {
        status: "released",
        functionVersion: "2",
        created: false,
        moved: true,
      },
      3000,
      "releasing",
    );

    expect(sent[0]?.input).toEqual({
      TableName: TABLE,
      Key: ITEM_KEY,
      // A release that succeeded stopped nowhere, so the step it was last on goes.
      UpdateExpression:
        "SET #status = :status, #updatedAt = :updatedAt, #functionVersion = :functionVersion, #created = :created, #moved = :moved REMOVE #step, #reason",
      ConditionExpression: "attribute_exists(id) AND #status <> :status",
      ExpressionAttributeNames: {
        "#status": "status",
        "#updatedAt": "updatedAt",
        "#functionVersion": "functionVersion",
        "#created": "created",
        "#moved": "moved",
        "#step": "step",
        "#reason": "reason",
      },
      ExpressionAttributeValues: {
        ":status": { S: "released" },
        ":updatedAt": { N: "3000" },
        ":functionVersion": { S: "2" },
        ":created": { BOOL: false },
        ":moved": { BOOL: true },
      },
    });
  });

  it("records any other outcome only over the status its writer left", async () => {
    const { table, sent } = setUp();

    await table.finish(
      KEY,
      { status: "failed", step: "create-function", reason: "EniLimitExceeded" },
      4000,
      "releasing",
    );

    expect(sent[0]?.input).toMatchObject({
      ConditionExpression: "#status = :from",
      ExpressionAttributeValues: {
        ":status": { S: "failed" },
        ":updatedAt": { N: "4000" },
        ":reason": { S: "EniLimitExceeded" },
        ":step": { S: "create-function" },
        ":from": { S: "releasing" },
      },
    });
  });

  it("gives a release up unless it is final, keeping why its last attempt stopped", async () => {
    let error: Error | undefined;
    const { table, sent } = setUp(() => {
      if (error !== undefined) throw error;
      return {};
    });

    await expect(table.abandon(KEY, 5000)).resolves.toBe(true);
    error = conditionFailed();
    await expect(table.abandon(KEY, 5000)).resolves.toBe(false);
    error = new TypeError("SYNTHETIC");
    await expect(table.abandon(KEY, 5000)).rejects.toThrow(TypeError);
    expect(sent[0]?.input).toEqual({
      TableName: TABLE,
      Key: ITEM_KEY,
      UpdateExpression: "SET #status = :abandoned, #updatedAt = :now",
      ConditionExpression: "#status IN (:queued, :releasing, :failed)",
      ExpressionAttributeNames: {
        "#status": "status",
        "#updatedAt": "updatedAt",
      },
      ExpressionAttributeValues: {
        ":abandoned": { S: "abandoned" },
        ":queued": { S: "queued" },
        ":releasing": { S: "releasing" },
        ":failed": { S: "failed" },
        ":now": { N: "5000" },
      },
    });
  });

  it("throws when the condition fails", async () => {
    const { table } = setUp(() => {
      throw conditionFailed();
    });

    await expect(
      table.finish(
        KEY,
        { status: "refused", reason: "not-queued" },
        4000,
        "queued",
      ),
    ).rejects.toThrow(ConditionalCheckFailedException);
  });
});

describe("createLiveVersionFinder", () => {
  function finder(answer: Answer) {
    const client = new DynamoDBClient({ region: "eu-west-2" });
    const sent = answering(client, answer);
    return { find: createLiveVersionFinder(client, TABLE), sent };
  }

  it("answers the version of the newest release recorded released, reading newest first", async () => {
    const { find, sent } = finder(() => ({
      Items: [{ version: { S: VERSION } }, { version: { S: "1.4.1" } }],
    }));

    await expect(find("development", "example")).resolves.toBe(VERSION);
    expect(sent).toEqual([
      {
        command: "QueryCommand",
        input: {
          TableName: TABLE,
          KeyConditionExpression: "#target = :target",
          FilterExpression: "#status = :released",
          ProjectionExpression: "#version",
          ExpressionAttributeNames: {
            "#target": "target",
            "#status": "status",
            "#version": "version",
          },
          ExpressionAttributeValues: {
            ":target": { S: "development/example" },
            ":released": { S: "released" },
          },
          ScanIndexForward: false,
          ConsistentRead: true,
          Limit: 25,
        },
      },
    ]);
  });

  // The filter is applied to what a page read, so a page of releases that failed holds none.
  it("reads on from a page that holds none", async () => {
    const pages = [
      { Items: [], LastEvaluatedKey: ITEM_KEY },
      { Items: [{ version: { S: "1.4.1" } }] },
    ];
    const { find, sent } = finder(() => pages.shift() ?? {});

    await expect(find("development", "example")).resolves.toBe("1.4.1");
    expect(sent).toHaveLength(2);
    expect(sent[1]?.input).toHaveProperty("ExclusiveStartKey", ITEM_KEY);
  });

  it("is undefined where no release is recorded released", async () => {
    const { find, sent } = finder(() => ({ Items: [] }));

    await expect(find("development", "example")).resolves.toBeUndefined();
    expect(sent).toHaveLength(1);
  });

  // Recorded before releases had versions, or holding anything that isn't one.
  it.each([{}, { version: { S: "v1.4.2" } }, { version: { N: "1" } }])(
    "passes over a release whose version is %j",
    async (item) => {
      const { find } = finder(() => ({
        Items: [item, { version: { S: "1.4.0" } }],
      }));

      await expect(find("development", "example")).resolves.toBe("1.4.0");
    },
  );
});

describe("recordOf", () => {
  it("reads what a release went on to record", () => {
    expect(
      recordOf({
        ...ITEM,
        status: { S: "released" },
        attempts: { N: "2" },
        functionVersion: { S: "3" },
        created: { BOOL: false },
        moved: { BOOL: true },
      }),
    ).toMatchObject({
      status: "released",
      version: VERSION,
      attempts: 2,
      functionVersion: "3",
      moved: true,
    });
  });

  it.each<[string, Record<string, AttributeValue | undefined>]>([
    ["a status it doesn't know", { status: { S: "done" } }],
    ["an ID that isn't a release's", { id: { S: "1" } }],
    ["a hash that isn't one", { sha256: { S: "abc" } }],
    // Recorded before releases had versions.
    ["no version", { version: undefined }],
    ["a version that isn't one", { version: { S: "v1.4.2" } }],
    ["no request time", { requestedAt: undefined }],
    ["a count that isn't whole", { attempts: { N: "0.5" } }],
    ["a name given as a number", { domain: { N: "1" } }],
  ])("is undefined for an item with %s", (_, change) => {
    const item = Object.fromEntries(
      Object.entries({ ...ITEM, ...change }).filter(
        (entry): entry is [string, AttributeValue] => entry[1] !== undefined,
      ),
    );

    expect(recordOf(item)).toBeUndefined();
  });
});
