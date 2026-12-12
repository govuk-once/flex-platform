import { ScanCommand } from "@aws-sdk/client-dynamodb";
import { assert, describe, expect, it, vi } from "vitest";

import { KeysRefused } from "./keys-refused.ts";
import { scanKeyTable } from "./scan-key-table.ts";

const ITEM = { keyId: { S: "20261106T120000Z" } };

function client(answer: object) {
  const send = vi.fn().mockResolvedValue(answer);
  return { dynamodb: { send }, send };
}

function commandOf(send: ReturnType<typeof vi.fn>): ScanCommand {
  const command: unknown = send.mock.calls[0]?.[0];
  assert.instanceOf(command, ScanCommand);
  return command;
}

describe("scanKeyTable", () => {
  it("reads every item of the table", async () => {
    const { dynamodb, send } = client({ Items: [ITEM] });

    await expect(scanKeyTable(dynamodb, "keys")).resolves.toEqual([ITEM]);
    expect(commandOf(send).input).toEqual({ TableName: "keys" });
    expect(send.mock.calls[0]).toHaveLength(1);
  });

  it("asks for what the table holds now when told to", async () => {
    const { dynamodb, send } = client({ Items: [] });

    await scanKeyTable(dynamodb, "keys", { consistent: true });

    expect(commandOf(send).input).toEqual({
      TableName: "keys",
      ConsistentRead: true,
    });
  });

  it("abandons the read after the time it is given", async () => {
    const { dynamodb, send } = client({ Items: [] });

    await scanKeyTable(dynamodb, "keys", { timeoutMs: 1_500 });

    const options: unknown = send.mock.calls[0]?.[1];
    expect(options).toEqual({
      abortSignal: expect.any(AbortSignal) as unknown,
    });
  });

  it.each([
    ["needs another page", { Items: [ITEM], LastEvaluatedKey: ITEM }],
    ["answers with no items", {}],
  ])("refuses a table that %s", async (_, answer) => {
    const { dynamodb } = client(answer);

    const error: unknown = await scanKeyTable(dynamodb, "keys").catch(
      (thrown: unknown) => thrown,
    );

    assert.instanceOf(error, KeysRefused);
    expect(error.reason).toBe("more_than_one_page");
  });
});
