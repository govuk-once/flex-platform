// A kind of key's private keys, as the edge reads them from the signing region: the table key
// rotation writes, which `@repo/key-tables` reads, and KMS, which decrypts a key only as the key it
// was made as. The caller token's keys and the sealing keys are both read with this. When each
// reads, and which keys it keeps, is its own.

import { createPrivateKey, type KeyObject } from "node:crypto";

import type { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DecryptCommand, type KMSClient } from "@aws-sdk/client-kms";
import {
  type PrivateKey,
  privateKeyContext,
  readPrivateKeys as readPrivateKeysTable,
} from "@repo/key-tables/private-keys-table";
import { scanKeyTable } from "@repo/key-tables/scan-key-table";

// One call's whole budget. The function has 10 seconds, and a kind's keys take at most two calls
// one after the other: a read, then a decrypt for each key the edge doesn't hold yet, at once. The
// table holds a few small items, so a read is one page.
const CALL_TIMEOUT_MS = 1_500;

/**
 * Every key in a private keys table, which also holds keys that have stopped, until rotation
 * removes them. `consistent` asks DynamoDB for what the table holds now, not a moment ago.
 */
export async function readPrivateKeys(
  dynamodb: Pick<DynamoDBClient, "send">,
  tableName: string,
  consistent = false,
): Promise<PrivateKey[]> {
  return readPrivateKeysTable(
    await scanKeyTable(dynamodb, tableName, {
      consistent,
      timeoutMs: CALL_TIMEOUT_MS,
    }),
  );
}

/** A stored key's private key, decrypted by KMS under the kind's `purpose` and the key's ID. */
export async function decryptPrivateKey(
  kms: Pick<KMSClient, "send">,
  { keyId, privateKey }: PrivateKey,
  purpose: string,
): Promise<KeyObject> {
  const { Plaintext } = await kms.send(
    new DecryptCommand({
      CiphertextBlob: privateKey,
      // As key rotation made it: a ciphertext decrypts only as the key it was made as.
      EncryptionContext: privateKeyContext(purpose, keyId),
    }),
    { abortSignal: AbortSignal.timeout(CALL_TIMEOUT_MS) },
  );
  if (Plaintext === undefined) throw new Error("KMS returned no key");
  return createPrivateKey({
    key: Buffer.from(Plaintext),
    format: "der",
    type: "pkcs8",
  });
}
