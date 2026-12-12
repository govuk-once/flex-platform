import { type DynamoDBClient, ScanCommand } from "@aws-sdk/client-dynamodb";

import type { KeyTableItem } from "./item.ts";
import { KeysRefused } from "./keys-refused.ts";

export interface ScanKeyTableOptions {
  /** Asks DynamoDB for what the table holds now, not a moment ago. */
  readonly consistent?: boolean;
  /** How long the read may take before it is abandoned. Unbounded but for the client's own limits when unset. */
  readonly timeoutMs?: number;
}

/**
 * Reads every item of a keys table, in one page. A page holds a megabyte, thousands of keys, and
 * rotation keeps a few. Part of the table could miss the key a reader needs, or the record of one
 * revoked, so a table that needs another page is refused rather than read page by page.
 */
export async function scanKeyTable(
  dynamodb: Pick<DynamoDBClient, "send">,
  table: string,
  { consistent = false, timeoutMs }: ScanKeyTableOptions = {},
): Promise<readonly KeyTableItem[]> {
  const command = new ScanCommand({
    TableName: table,
    ...(consistent && { ConsistentRead: true }),
  });
  const { Items, LastEvaluatedKey } = await (timeoutMs === undefined
    ? dynamodb.send(command)
    : dynamodb.send(command, { abortSignal: AbortSignal.timeout(timeoutMs) }));
  if (Items === undefined || LastEvaluatedKey !== undefined) {
    throw new KeysRefused("more_than_one_page");
  }
  return Items;
}
