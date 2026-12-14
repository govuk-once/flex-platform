// The two tables a kind of key is kept in, as key rotation writes them and every reader reads
// them. Each is keyed by `keyId`:
//
//   private keys  { keyId, privateKey, activeFrom, activeUntil? }   one per key held
//   public keys   { keyId, publicKey, activeFrom, activeUntil? }    one per key held
//                 { keyId, revokedAt }                              a key revoked, in its key's place
//                 { keyId: "#version", version }                    how many times the tables have changed
//
// Field names suit any kind of key, and this package names no kind. Every item is written by a
// function here and read by one here, so a reader refuses exactly what rotation never writes.

import type { AttributeValue } from "@aws-sdk/client-dynamodb";

/** One item of a keys table, as DynamoDB gives it and takes it. */
export type KeyTableItem = Readonly<Record<string, AttributeValue>>;

/** The attribute both tables are keyed by: a key's ID, or the version item's name. */
export const KEY_ID_ATTRIBUTE = "keyId";

/** The key of the item `keyId` names, for a write that removes it. */
export function keyTableKey(keyId: string): KeyTableItem {
  return { [KEY_ID_ATTRIBUTE]: { S: keyId } };
}

/**
 * A time or a count as the tables hold one: a whole number that isn't negative. Times are seconds
 * since the epoch.
 */
export function wholeNumber(
  value: AttributeValue | undefined,
): number | undefined {
  if (value?.N === undefined) return undefined;
  const number = Number(value.N);
  return Number.isSafeInteger(number) && number >= 0 ? number : undefined;
}
