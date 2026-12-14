// A kind of key's private keys, as the edge reads them from the signing region: the table key
// rotation writes, and KMS, which decrypts a key only as the key it was made as. The caller
// token's keys and the sealing keys are both read with this. When each reads, and which keys it
// keeps, is its own.

import { createPrivateKey, type KeyObject } from "node:crypto";

import {
  type AttributeValue,
  type DynamoDBClient,
  ScanCommand,
} from "@aws-sdk/client-dynamodb";
import { DecryptCommand, type KMSClient } from "@aws-sdk/client-kms";
import { type PrivateKeyItem } from "@repo/frontdoor-shared";
import { isKeyId } from "@repo/platform-contract/key-id";

// One call's whole budget. The function has 10 seconds, and a kind's keys take at most two calls
// one after the other: a read, then a decrypt for each key the edge doesn't hold yet, at once. The
// table holds a few small items, so a read is one page.
const CALL_TIMEOUT_MS = 1_500;

/** A key in the table, as the edge reads it. Times are seconds since the epoch. */
export interface StoredKey {
  readonly kid: string;
  /** The private key as KMS encrypted it. */
  readonly privateKey: Uint8Array;
  readonly activeFrom: number;
  readonly activeUntil?: number;
}

function numberOf(value: AttributeValue | undefined): number | undefined {
  if (value?.N === undefined) return undefined;
  const number = Number(value.N);
  return Number.isSafeInteger(number) ? number : undefined;
}

// The table holds what key rotation writes. Anything else is refused, whole.
function storedKey(
  item: Partial<Record<keyof PrivateKeyItem, AttributeValue>>,
): StoredKey {
  const kid = item.keyId?.S;
  const privateKey = item.privateKey?.B;
  const activeFrom = numberOf(item.activeFrom);
  const activeUntil = numberOf(item.activeUntil);
  if (
    kid === undefined ||
    !isKeyId(kid) ||
    privateKey === undefined ||
    activeFrom === undefined ||
    (item.activeUntil !== undefined &&
      (activeUntil === undefined || activeUntil <= activeFrom))
  ) {
    throw new Error("The private keys table holds something that isn't a key");
  }
  return {
    kid,
    privateKey,
    activeFrom,
    ...(activeUntil !== undefined && { activeUntil }),
  };
}

/**
 * Every key in a private keys table, which also holds keys that have stopped, until rotation
 * removes them. `consistent` asks DynamoDB for what the table holds now, not a moment ago.
 */
export async function readPrivateKeys(
  dynamodb: Pick<DynamoDBClient, "send">,
  tableName: string,
  consistent = false,
): Promise<StoredKey[]> {
  const { Items, LastEvaluatedKey } = await dynamodb.send(
    new ScanCommand({
      TableName: tableName,
      ...(consistent && { ConsistentRead: true }),
    }),
    { abortSignal: AbortSignal.timeout(CALL_TIMEOUT_MS) },
  );
  // A page holds a megabyte, thousands of keys. Part of the table could miss the key a request
  // needs, so a read that would need another page fails.
  if (Items === undefined || LastEvaluatedKey !== undefined) {
    throw new Error("The private keys table answered with more than one page");
  }
  return Items.map(storedKey);
}

/** A stored key's private key, decrypted by KMS under the kind's `purpose` and the key's ID. */
export async function decryptPrivateKey(
  kms: Pick<KMSClient, "send">,
  { kid, privateKey }: StoredKey,
  purpose: string,
): Promise<KeyObject> {
  const { Plaintext } = await kms.send(
    new DecryptCommand({
      CiphertextBlob: privateKey,
      // As key rotation made it: a ciphertext decrypts only as the key it was made as.
      EncryptionContext: { purpose, kid },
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
