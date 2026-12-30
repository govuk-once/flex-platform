import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { DynamoDBClient, GetItemCommand } from "@aws-sdk/client-dynamodb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { awsClient } from "./aws-client.ts";

describe("awsClient", () => {
  let asked = 0;
  // Takes each request and never answers it.
  const silent = createServer(() => {
    asked += 1;
  });

  beforeAll(
    () => new Promise<void>((done) => silent.listen(0, "127.0.0.1", done)),
  );
  afterAll(() => {
    silent.closeAllConnections();
    silent.close();
  });

  it("gives up on a service that doesn't answer, after a second try", async () => {
    const { port } = silent.address() as AddressInfo;
    const client = new DynamoDBClient({
      ...awsClient("eu-west-2"),
      endpoint: `http://127.0.0.1:${String(port)}`,
      credentials: {
        accessKeyId: "SYNTHETIC_ACCESS_KEY_ID",
        secretAccessKey: "SYNTHETIC_SECRET_ACCESS_KEY",
      },
    });

    await expect(
      client.send(new GetItemCommand({ TableName: "table", Key: {} })),
    ).rejects.toMatchObject({ name: "TimeoutError" });
    expect(asked).toBe(2);
  }, 10_000);
});
