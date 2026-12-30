import { S3Client } from "@aws-sdk/client-s3";
import { SQSClient } from "@aws-sdk/client-sqs";
import {
  parseReleaseMessage,
  type ReleaseRequest,
} from "@repo/shared-common/release-request";
import { type ReleaseTable } from "@repo/shared-common/release-table";
import { uuidV7 } from "@repo/utils/uuid-v7";
import { assert, describe, expect, it } from "vitest";

import {
  answering,
  BUNDLE,
  COMMIT,
  CONFIG,
  TRACE_ID,
  VERSION,
} from "../../test/helpers.ts";
import {
  createBundleFinder,
  createReleaseQueue,
  createScanFinder,
} from "./release-queue.ts";

const KEY = `example/bundle/${BUNDLE.sha256}.zip`;

const VERSION_ID = "3HL4kqtJlcpXroDTDmJ.rmSpXd3dIbrHY";

describe("createBundleFinder", () => {
  // By listing, which the bucket allows whatever GuardDuty has tagged the object, or not yet.
  it("finds the version of the object under the key, by listing the key's versions", async () => {
    const s3 = new S3Client({ region: "eu-west-2" });
    const sent = answering(s3, () => ({
      Versions: [{ Key: KEY, VersionId: VERSION_ID, IsLatest: true }],
    }));

    await expect(createBundleFinder(CONFIG.uploads, s3)(KEY)).resolves.toBe(
      VERSION_ID,
    );
    expect(sent).toEqual([
      {
        command: "ListObjectVersionsCommand",
        input: {
          Bucket: CONFIG.uploads.bucket,
          ExpectedBucketOwner: CONFIG.uploads.bucketOwner,
          Prefix: KEY,
          MaxKeys: 1,
        },
      },
    ]);
  });

  // A listing matches by prefix, so its first entry is never taken on trust.
  it.each<[string, object]>([
    ["no entry", {}],
    ["no versions", { Versions: [] }],
    [
      "only a longer key that starts with the key",
      {
        Versions: [
          { Key: `${KEY}.part`, VersionId: VERSION_ID, IsLatest: true },
        ],
      },
    ],
    [
      "a version that isn't the key's latest",
      { Versions: [{ Key: KEY, VersionId: VERSION_ID, IsLatest: false }] },
    ],
    [
      "a version that doesn't say it is the latest",
      { Versions: [{ Key: KEY, VersionId: VERSION_ID }] },
    ],
    [
      "an entry with no version ID",
      { Versions: [{ Key: KEY, IsLatest: true }] },
    ],
    [
      "only a delete marker",
      {
        DeleteMarkers: [{ Key: KEY, VersionId: VERSION_ID, IsLatest: true }],
      },
    ],
  ])("finds nothing where the listing has %s", async (_, listing) => {
    const s3 = new S3Client({ region: "eu-west-2" });
    answering(s3, () => listing);

    await expect(
      createBundleFinder(CONFIG.uploads, s3)(KEY),
    ).resolves.toBeUndefined();
  });

  it("passes on anything else S3 answers, such as a refusal", async () => {
    const s3 = new S3Client({ region: "eu-west-2" });
    answering(s3, () => {
      throw new TypeError("SYNTHETIC");
    });

    await expect(createBundleFinder(CONFIG.uploads, s3)(KEY)).rejects.toThrow(
      TypeError,
    );
  });
});

describe("createScanFinder", () => {
  it("reads the tag GuardDuty set on that version of the bundle", async () => {
    const s3 = new S3Client({ region: "eu-west-2" });
    const sent = answering(s3, () => ({
      TagSet: [
        { Key: "owner", Value: "FAILED" },
        { Key: "GuardDutyMalwareScanStatus", Value: "NO_THREATS_FOUND" },
      ],
    }));

    await expect(
      createScanFinder(CONFIG.uploads, s3)(KEY, VERSION_ID),
    ).resolves.toBe("NO_THREATS_FOUND");
    expect(sent).toEqual([
      {
        command: "GetObjectTaggingCommand",
        input: {
          Bucket: CONFIG.uploads.bucket,
          ExpectedBucketOwner: CONFIG.uploads.bucketOwner,
          Key: KEY,
          VersionId: VERSION_ID,
        },
      },
    ]);
  });

  it.each<[string, object]>([
    ["no tags", {}],
    ["only another tag", { TagSet: [{ Key: "owner", Value: "FAILED" }] }],
    [
      "a value GuardDuty doesn't give",
      { TagSet: [{ Key: "GuardDutyMalwareScanStatus", Value: "CLEAN" }] },
    ],
  ])("finds no scan where the bundle has %s", async (_, tagging) => {
    const s3 = new S3Client({ region: "eu-west-2" });
    answering(s3, () => tagging);

    await expect(
      createScanFinder(CONFIG.uploads, s3)(KEY, VERSION_ID),
    ).resolves.toBeUndefined();
  });

  it("passes on anything else S3 answers, such as a refusal", async () => {
    const s3 = new S3Client({ region: "eu-west-2" });
    answering(s3, () => {
      throw new TypeError("SYNTHETIC");
    });

    await expect(
      createScanFinder(CONFIG.uploads, s3)(KEY, VERSION_ID),
    ).rejects.toThrow(TypeError);
  });
});

describe("createReleaseQueue", () => {
  const request: ReleaseRequest = {
    environment: "development",
    domain: "example",
    version: VERSION,
    sha256: BUNDLE.sha256,
    versionId: VERSION_ID,
    runId: "12345678901",
    commit: COMMIT,
  };
  const REQUESTED_AT = 1_800_000_000_000;
  const RANDOM = new Uint8Array(10).fill(7);
  const ID = uuidV7(REQUESTED_AT, RANDOM);
  const KEY = { environment: "development", domain: "example", id: ID };

  function queue(sqsAnswer: () => object = () => ({ MessageId: "1" })) {
    const calls: unknown[][] = [];
    const table: ReleaseTable = {
      create: (...args) => {
        calls.push(["create", ...args]);
        return Promise.resolve();
      },
      get: () => Promise.reject(new Error("unused")),
      claim: () => Promise.reject(new Error("unused")),
      progress: () => Promise.reject(new Error("unused")),
      abandon: () => Promise.reject(new Error("unused")),
      finish: (...args) => {
        calls.push(["finish", ...args]);
        return Promise.resolve();
      },
    };
    const sqs = new SQSClient({ region: "eu-west-2" });
    const sent = answering(sqs, sqsAnswer);
    const queueRelease = createReleaseQueue({
      releases: CONFIG.releases,
      region: "eu-west-2",
      now: () => REQUESTED_AT,
      random: () => RANDOM,
      table,
      sqs,
    });
    return { queueRelease, calls, sent };
  }

  it("records the release, then sends its key in the domain's group with the request's trace, and answers its ID", async () => {
    const { queueRelease, calls, sent } = queue();

    await expect(queueRelease(request, TRACE_ID)).resolves.toBe(ID);

    expect(calls).toEqual([["create", ID, request, REQUESTED_AT]]);
    expect(sent).toEqual([
      {
        command: "SendMessageCommand",
        input: {
          QueueUrl: CONFIG.releases.queueUrl,
          MessageBody: expect.any(String) as unknown,
          MessageAttributes: {
            traceId: { DataType: "String", StringValue: TRACE_ID },
          },
          MessageGroupId: "development.example",
          MessageDeduplicationId: ID,
        },
      },
    ]);
    const input = sent[0]?.input;
    assert(
      typeof input === "object" &&
        input !== null &&
        "MessageBody" in input &&
        typeof input.MessageBody === "string",
    );
    expect(parseReleaseMessage(input.MessageBody)).toEqual(KEY);
  });

  it("records a release it couldn't queue as refused, and passes on the queue's error", async () => {
    const { queueRelease, calls } = queue(() => {
      throw new TypeError("SYNTHETIC");
    });

    await expect(queueRelease(request, TRACE_ID)).rejects.toThrow(TypeError);
    expect(calls).toContainEqual([
      "finish",
      KEY,
      { status: "refused", step: "queue", reason: "not-queued" },
      REQUESTED_AT,
      "queued",
    ]);
  });

  it("records nothing the worker couldn't read back", async () => {
    const { queueRelease, calls, sent } = queue();

    await expect(
      queueRelease({ ...request, versionId: "a version" }, TRACE_ID),
    ).rejects.toThrow(TypeError);
    expect(calls).toEqual([]);
    expect(sent).toEqual([]);
  });

  // AWS's own examples of a version ID hold "+" and "/".
  it("records a version ID in base64's characters", async () => {
    const { queueRelease, calls } = queue();
    const versionId =
      "3/L4kqtJlcpXroDTDmJ+rmSpXd3dIbrHY+MTRCxf3vjVBH40Nr8X8gdRQBpUMLUo";

    await queueRelease({ ...request, versionId }, TRACE_ID);

    expect(calls).toEqual([
      ["create", ID, { ...request, versionId }, REQUESTED_AT],
    ]);
  });
});
