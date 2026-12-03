// The function's one port, as an AWS call: a scan of the public keys table, in the function's own
// region, where key rotation keeps it.

import { DynamoDBClient, ScanCommand } from "@aws-sdk/client-dynamodb";

import type { JwksPorts } from "./handler.ts";
import { type KeyItem, KeysRefused } from "./keys.ts";
import type { JwksConfig } from "./types.ts";

// Two tries, each bounded, so a store that doesn't answer is a failed read the function answers
// for itself, well inside its own timeout. Without throwOnRequestTimeout the SDK only logs a
// breach of requestTimeout.
const CLIENT = {
  maxAttempts: 2,
  requestHandler: {
    connectionTimeout: 1_000,
    requestTimeout: 2_000,
    throwOnRequestTimeout: true,
  },
} as const;

/**
 * Reads every item of the table, in one page. A table that needs another isn't one rotation
 * keeps, which is a few keys, so the read fails rather than go on page by page.
 *
 * Consistently: an answer is kept for an hour by whoever asked, so it is never taken from a copy
 * of the table that hasn't caught up with a revocation.
 */
export function scanKeyTable(
  dynamodb: Pick<DynamoDBClient, "send">,
  table: string,
): () => Promise<readonly KeyItem[]> {
  return async () => {
    const { Items, LastEvaluatedKey } = await dynamodb.send(
      new ScanCommand({ TableName: table, ConsistentRead: true }),
    );
    if (Items === undefined || LastEvaluatedKey !== undefined) {
      throw new KeysRefused("more_than_one_page");
    }
    return Items;
  };
}

export function awsPorts(config: JwksConfig, region: string): JwksPorts {
  const dynamodb = new DynamoDBClient({ ...CLIENT, region });
  return { read: scanKeyTable(dynamodb, config.publicKeysTable) };
}
