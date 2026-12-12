// The public keys table, as `@repo/key-tables` reads it, made into the key set the function
// publishes. A table that was not written as rotation writes it is refused whole, and so is one
// that holds a key that isn't RSA, so nothing in it is published.

import { createPublicKey } from "node:crypto";

import type { KeyTableItem } from "@repo/key-tables/item";
import { activeAt } from "@repo/key-tables/key-times";
import { KeysRefused } from "@repo/key-tables/keys-refused";
import { readPublicKeys } from "@repo/key-tables/public-keys-table";
import { heldValue } from "@repo/utils/held-value";
import { sortedNames } from "@repo/utils/sorted-names";

/** A public key to encrypt to, as a JWK. `kid` is rotation's key ID. */
export interface SealingJwk {
  readonly kty: "RSA";
  readonly n: string;
  readonly e: string;
  readonly kid: string;
  readonly use: "enc";
  readonly alg: "RSA-OAEP-256";
}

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

/**
 * The keys to encrypt to at `nowSeconds`: each that has started and has not stopped, by key ID. A
 * key made ahead of its start is left out until then, and one that has stopped is left out though
 * rotation still holds it. Every item is read first, so one the function can't read refuses the
 * set whole, whenever its key would have been used.
 */
export function currentKeys(
  items: readonly KeyTableItem[],
  nowSeconds: number,
): SealingJwk[] {
  const held = new Map(
    readPublicKeys(items).keys.map((key) => {
      const jwk = rsaKey(key.publicKey);
      if (jwk === undefined) throw new KeysRefused("item_not_a_key");
      return [key.keyId, { jwk, times: key }];
    }),
  );
  return sortedNames(held.keys()).flatMap((kid) => {
    const { jwk, times } = heldValue(held, kid);
    if (!activeAt(times, nowSeconds)) return [];
    return [
      {
        kty: "RSA",
        n: jwk.n,
        e: jwk.e,
        kid,
        use: "enc",
        alg: "RSA-OAEP-256",
      },
    ];
  });
}
