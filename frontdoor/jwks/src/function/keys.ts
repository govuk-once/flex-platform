// The public keys table as key rotation writes it, read into the key set the function publishes.
//
//   { keyId, publicKey, activeFrom, activeUntil? }   a key rotation holds
//   { keyId, revokedAt }                             a key revoked in the last day, in its place
//   { keyId: "#version", version }                   how many times the tables have changed
//
// A revoked key's record and the version item hold no key, and are passed over. Anything else
// refuses the read whole: the table was not written as rotation writes it, so nothing in it is
// published.

import { createPublicKey } from "node:crypto";

import type { AttributeValue } from "@aws-sdk/client-dynamodb";
import { isKeyId } from "@repo/platform-contract/key-id";
import { heldValue } from "@repo/utils/held-value";
import { sortedNames } from "@repo/utils/sorted-names";

/** One item of the public keys table, as DynamoDB gives it. */
export type KeyItem = Readonly<Record<string, AttributeValue>>;

/** The version item's key, as key rotation writes it: never a key ID. */
const VERSION_ITEM = "#version";

/** A public key to encrypt to, as a JWK. `kid` is rotation's key ID. */
export interface SealingJwk {
  readonly kty: "RSA";
  readonly n: string;
  readonly e: string;
  readonly kid: string;
  readonly use: "enc";
  readonly alg: "RSA-OAEP-256";
}

/** Why the function itself refused what a read gave it. Each is fixed, and says nothing of an item. */
export type KeysRefusal =
  | "item_without_key_id"
  | "item_not_a_key"
  | "revoked_item_with_key"
  | "more_than_one_page";

export class KeysRefused extends Error {
  constructor(readonly reason: KeysRefusal) {
    super(`The public keys were refused: ${reason}`);
  }
}

const seconds = (value: AttributeValue | undefined): number | undefined => {
  if (value?.N === undefined) return undefined;
  const number = Number(value.N);
  return Number.isSafeInteger(number) && number >= 0 ? number : undefined;
};

// The public key as KMS made it: DER, as a SubjectPublicKeyInfo. Anything but RSA is refused.
function rsaKey(der: Uint8Array): Pick<SealingJwk, "n" | "e"> | undefined {
  try {
    const key = createPublicKey({
      key: Buffer.from(der),
      format: "der",
      type: "spki",
    });
    if (key.asymmetricKeyType !== "rsa") return undefined;
    const { n, e } = key.export({ format: "jwk" });
    return n === undefined || e === undefined ? undefined : { n, e };
  } catch {
    return undefined;
  }
}

interface HeldKey {
  readonly jwk: Pick<SealingJwk, "n" | "e">;
  readonly activeFrom: number;
  readonly activeUntil?: number;
}

function heldKeys(items: readonly KeyItem[]): Map<string, HeldKey> {
  const keys = new Map<string, HeldKey>();
  for (const item of items) {
    const kid = item.keyId?.S;
    if (kid === VERSION_ITEM) continue;
    if (kid === undefined || !isKeyId(kid)) {
      throw new KeysRefused("item_without_key_id");
    }
    if (item.revokedAt !== undefined) {
      // An item is a key or the record of one revoked, never both, as rotation's own read holds.
      if (item.publicKey !== undefined) {
        throw new KeysRefused("revoked_item_with_key");
      }
      continue;
    }
    const publicKey = item.publicKey?.B;
    const jwk = publicKey === undefined ? undefined : rsaKey(publicKey);
    const activeFrom = seconds(item.activeFrom);
    const activeUntil = seconds(item.activeUntil);
    if (
      jwk === undefined ||
      activeFrom === undefined ||
      (item.activeUntil !== undefined &&
        (activeUntil === undefined || activeUntil <= activeFrom))
    ) {
      throw new KeysRefused("item_not_a_key");
    }
    keys.set(kid, {
      jwk,
      activeFrom,
      ...(activeUntil !== undefined && { activeUntil }),
    });
  }
  return keys;
}

/**
 * The keys to encrypt to at `nowSeconds`: each that has started and has not stopped, by key ID. A
 * key made ahead of its start is left out until then, and one that has stopped is left out though
 * rotation still holds it. Every item is read first, so one the function can't read refuses the
 * set whole, whenever its key would have been used.
 */
export function currentKeys(
  items: readonly KeyItem[],
  nowSeconds: number,
): SealingJwk[] {
  const held = heldKeys(items);
  return sortedNames(held.keys()).flatMap((kid) => {
    const key = heldValue(held, kid);
    if (
      key.activeFrom > nowSeconds ||
      (key.activeUntil !== undefined && key.activeUntil <= nowSeconds)
    ) {
      return [];
    }
    return [
      {
        kty: "RSA",
        n: key.jwk.n,
        e: key.jwk.e,
        kid,
        use: "enc",
        alg: "RSA-OAEP-256",
      },
    ];
  });
}
