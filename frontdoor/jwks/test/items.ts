import { generateKeyPairSync, type KeyObject } from "node:crypto";

import type { KeyTableItem } from "@repo/key-tables/item";
import {
  publicKeyItem,
  revokedKeyItem,
  versionItem,
} from "@repo/key-tables/public-keys-table";

/**
 * An RSA public key. 2048 bits, which is made in a fraction of the time a sealing key's 4096
 * takes, and reads the same way.
 */
export function rsaPublicKey(): KeyObject {
  return generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey;
}

/** A public key as KMS returns one: DER, as a SubjectPublicKeyInfo. */
export function der(key: KeyObject): Uint8Array {
  return new Uint8Array(key.export({ format: "der", type: "spki" }));
}

/** A key's item, as key rotation writes it. Times are in seconds since the epoch. */
export function keyItem(
  keyId: string,
  key: KeyObject,
  activeFrom: number,
  activeUntil?: number,
): KeyTableItem {
  return publicKeyItem({
    keyId,
    publicKey: der(key),
    activeFrom,
    ...(activeUntil !== undefined && { activeUntil }),
  });
}

/** A revoked key's record, which takes its key's place for a day. */
export function revokedItem(keyId: string, revokedAt: number): KeyTableItem {
  return revokedKeyItem({ keyId, revokedAt });
}

/** How many times rotation has changed the tables. */
export const VERSION_ITEM: KeyTableItem = versionItem(3);
