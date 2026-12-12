// The function's one port, as an AWS call: a scan of the public keys table, in the function's own
// region, where key rotation keeps it.

import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { scanKeyTable } from "@repo/key-tables/scan-key-table";

import type { JwksPorts } from "./handler.ts";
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
 * Reads the table consistently: an answer is kept for an hour by whoever asked, so it is never
 * taken from a copy of the table that hasn't caught up with a revocation.
 */
export function readKeyTable(
  dynamodb: Pick<DynamoDBClient, "send">,
  table: string,
): JwksPorts["read"] {
  return () => scanKeyTable(dynamodb, table, { consistent: true });
}

export function awsPorts(config: JwksConfig, region: string): JwksPorts {
  const dynamodb = new DynamoDBClient({ ...CLIENT, region });
  return { read: readKeyTable(dynamodb, config.publicKeysTable) };
}
