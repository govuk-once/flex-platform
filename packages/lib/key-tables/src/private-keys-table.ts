// The private keys table: a kind's private keys, each as KMS encrypted it. It also holds keys that
// have stopped, until rotation removes them, so a reader chooses by the times.

import { isKeyId } from "@repo/platform-contract/key-id";

import { KEY_ID_ATTRIBUTE, type KeyTableItem, keyTableKey } from "./item.ts";
import { type KeyTimes, keyTimesItem, keyTimesOf } from "./key-times.ts";
import { KeysRefused } from "./keys-refused.ts";

export interface PrivateKey extends KeyTimes {
  readonly keyId: string;
  /** The private key as KMS encrypted it. */
  readonly privateKey: Uint8Array;
}

/** A key's item. */
export function privateKeyItem(key: PrivateKey): KeyTableItem {
  return {
    ...keyTableKey(key.keyId),
    privateKey: { B: key.privateKey },
    ...keyTimesItem(key),
  };
}

/**
 * Reads every item of the table. Each is a key, and anything else refuses the read whole, as
 * `KeysRefused`: the table was not written as rotation writes it.
 */
export function readPrivateKeys(items: readonly KeyTableItem[]): PrivateKey[] {
  return items.map((item) => {
    const keyId = item[KEY_ID_ATTRIBUTE]?.S;
    if (keyId === undefined || !isKeyId(keyId)) {
      throw new KeysRefused("item_without_key_id");
    }
    const privateKey = item.privateKey?.B;
    const times = keyTimesOf(item);
    if (privateKey === undefined || times === undefined) {
      throw new KeysRefused("item_not_a_key");
    }
    return { keyId, privateKey, ...times };
  });
}

/**
 * The encryption context KMS binds a private key to: its kind's `purpose` and its own ID. Rotation
 * makes a key under it and a reader decrypts with it, so a ciphertext only ever decrypts as the key
 * it was made as.
 */
export function privateKeyContext(
  purpose: string,
  keyId: string,
): { readonly purpose: string; readonly kid: string } {
  return { purpose, kid: keyId };
}
