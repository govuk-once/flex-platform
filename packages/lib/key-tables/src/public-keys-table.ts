// The public keys table: a kind's public keys, the record of each key revoked in the last day, and
// the count of how many times the kind's tables have changed.

import type { AttributeValue } from "@aws-sdk/client-dynamodb";
import { isKeyId } from "@repo/platform-contract/key-id";

import {
  KEY_ID_ATTRIBUTE,
  type KeyTableItem,
  keyTableKey,
  wholeNumber,
} from "./item.ts";
import { type KeyTimes, keyTimesItem, keyTimesOf } from "./key-times.ts";
import { KeysRefused } from "./keys-refused.ts";

/** The version item's key: never a key ID. */
export const VERSION_ITEM = "#version";

export interface PublicKey extends KeyTimes {
  readonly keyId: string;
  /** The public key as KMS returned it: DER, as a SubjectPublicKeyInfo. */
  readonly publicKey: Uint8Array;
}

export interface RevokedKey {
  readonly keyId: string;
  /** When it was revoked, in seconds since the epoch. */
  readonly revokedAt: number;
}

/** What the table holds. */
export interface PublicKeys {
  /** How many times the tables have changed: 0 for a table with no version item. */
  readonly version: number;
  readonly keys: readonly PublicKey[];
  readonly revoked: readonly RevokedKey[];
}

/** A key's item. */
export function publicKeyItem(key: PublicKey): KeyTableItem {
  return {
    ...keyTableKey(key.keyId),
    publicKey: { B: key.publicKey },
    ...keyTimesItem(key),
  };
}

/** A revoked key's record, which takes its key's place. */
export function revokedKeyItem({ keyId, revokedAt }: RevokedKey): KeyTableItem {
  return { ...keyTableKey(keyId), revokedAt: { N: String(revokedAt) } };
}

/** The version item, at `version`. */
export function versionItem(version: number): KeyTableItem {
  return { ...keyTableKey(VERSION_ITEM), version: { N: String(version) } };
}

/**
 * The condition a write of the version item carries, so it is written only while the table is
 * still at the version `seen`: 0 for a table that has never changed, and so has no version item.
 */
export function versionUnchanged(seen: number): {
  readonly ConditionExpression: string;
  readonly ExpressionAttributeValues?: Record<string, AttributeValue>;
} {
  return seen === 0
    ? { ConditionExpression: `attribute_not_exists(${KEY_ID_ATTRIBUTE})` }
    : {
        ConditionExpression: "version = :seen",
        ExpressionAttributeValues: { ":seen": { N: String(seen) } },
      };
}

/**
 * Reads every item of the table. An item is the version, a revoked key's record or a key, and
 * anything else refuses the read whole, as `KeysRefused`: the table was not written as rotation
 * writes it. A revoked key's record that holds a key is refused too: it is one or the other.
 *
 * What kind of key the bytes hold is the reader's own to check.
 */
export function readPublicKeys(items: readonly KeyTableItem[]): PublicKeys {
  let version = 0;
  const keys: PublicKey[] = [];
  const revoked: RevokedKey[] = [];

  for (const item of items) {
    const keyId = item[KEY_ID_ATTRIBUTE]?.S;

    if (keyId === VERSION_ITEM) {
      const count = wholeNumber(item.version);
      if (count === undefined || count < 1) {
        throw new KeysRefused("item_not_a_version");
      }
      version = count;
      continue;
    }

    if (keyId === undefined || !isKeyId(keyId)) {
      throw new KeysRefused("item_without_key_id");
    }

    if (item.revokedAt !== undefined) {
      if (item.publicKey !== undefined) {
        throw new KeysRefused("revoked_item_with_key");
      }
      const revokedAt = wholeNumber(item.revokedAt);
      if (revokedAt === undefined) {
        throw new KeysRefused("revoked_item_without_time");
      }
      revoked.push({ keyId, revokedAt });
      continue;
    }

    const publicKey = item.publicKey?.B;
    const times = keyTimesOf(item);
    if (publicKey === undefined || times === undefined) {
      throw new KeysRefused("item_not_a_key");
    }
    keys.push({ keyId, publicKey, ...times });
  }

  return { version, keys, revoked };
}
