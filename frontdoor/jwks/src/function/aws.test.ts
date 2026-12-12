import { createServer, type IncomingMessage, type Server } from "node:http";

import { type DynamoDBClient, ScanCommand } from "@aws-sdk/client-dynamodb";
import { KeysRefused } from "@repo/key-tables/keys-refused";
import {
  afterEach,
  assert,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { awsPorts, readKeyTable } from "./aws.ts";

const TABLE = "frontdoor-sandbox-sealing-public-keys";

describe("readKeyTable", () => {
  const scanning = (page: object) => {
    const commands: unknown[] = [];
    const dynamodb = {
      send: (command: unknown) => {
        commands.push(command);
        return Promise.resolve(page);
      },
    } as unknown as Pick<DynamoDBClient, "send">;
    return { read: readKeyTable(dynamodb, TABLE), commands };
  };

  it("reads the whole table in one consistent scan", async () => {
    const items = [{ keyId: { S: "#version" }, version: { N: "1" } }];
    const { read, commands } = scanning({ Items: items });

    expect(await read()).toEqual(items);
    expect(commands).toHaveLength(1);
    const [command] = commands;
    assert.instanceOf(command, ScanCommand);
    expect(command.input).toEqual({ TableName: TABLE, ConsistentRead: true });
  });

  it("refuses a table that needs a second page, without asking for it", async () => {
    const { read, commands } = scanning({
      Items: [],
      LastEvaluatedKey: { keyId: { S: "20261106T120000Z" } },
    });

    const error = await read().catch((thrown: unknown) => thrown);
    assert.instanceOf(error, KeysRefused);
    expect(error.reason).toBe("more_than_one_page");
    expect(commands).toHaveLength(1);
  });

  it("refuses an answer with no items", async () => {
    const { read } = scanning({});

    await expect(read()).rejects.toBeInstanceOf(KeysRefused);
  });
});

interface Call {
  readonly target: string;
  readonly region: string;
  readonly body: Record<string, unknown>;
}

// A stand-in for DynamoDB: it records each call with the region it was signed for, and answers
// as `answer` says.
let server: Server;
let calls: Call[];
let answer: { status: number; body: object };

function read(request: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let body = "";
    request.on("data", (chunk: Buffer) => (body += chunk.toString()));
    request.on("end", () => resolve(body));
  });
}

beforeEach(async () => {
  calls = [];
  answer = { status: 200, body: { Items: [] } };
  server = createServer((request, response) => {
    void read(request).then((text) => {
      const [, region = ""] =
        /Credential=[^/]+\/\d+\/([^/]+)\//.exec(
          request.headers.authorization ?? "",
        ) ?? [];
      calls.push({
        target: String(request.headers["x-amz-target"] ?? ""),
        region,
        body: JSON.parse(text) as Record<string, unknown>,
      });
      response.statusCode = answer.status;
      response.setHeader("content-type", "application/x-amz-json-1.0");
      response.end(JSON.stringify(answer.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  // A string only for a pipe or socket path, and null before it listens.
  assert(typeof address === "object" && address !== null);
  vi.stubEnv("AWS_ENDPOINT_URL", `http://127.0.0.1:${String(address.port)}`);
  vi.stubEnv("AWS_ACCESS_KEY_ID", "SYNTHETIC_JWKS");
  vi.stubEnv("AWS_SECRET_ACCESS_KEY", "SYNTHETIC_SECRET");
  vi.stubEnv("AWS_SESSION_TOKEN", "SYNTHETIC_TOKEN");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await new Promise((resolve) => server.close(resolve));
});

describe("awsPorts", () => {
  it("scans the table it is built with, in the region it is given", async () => {
    answer = {
      status: 200,
      body: { Items: [{ keyId: { S: "#version" }, version: { N: "2" } }] },
    };

    expect(
      await awsPorts({ publicKeysTable: TABLE }, "eu-west-2").read(),
    ).toEqual([{ keyId: { S: "#version" }, version: { N: "2" } }]);
    expect(calls).toEqual([
      {
        target: "DynamoDB_20120810.Scan",
        region: "eu-west-2",
        body: { TableName: TABLE, ConsistentRead: true },
      },
    ]);
  });

  it("fails a read DynamoDB refuses, by AWS's name for it, without trying again", async () => {
    answer = {
      status: 400,
      body: {
        __type: "com.amazon.coral.service#AccessDeniedException",
        Message: "not authorized",
      },
    };

    await expect(
      awsPorts({ publicKeysTable: TABLE }, "eu-west-2").read(),
    ).rejects.toMatchObject({ name: "AccessDeniedException" });
    expect(calls).toHaveLength(1);
  });
});
