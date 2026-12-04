// A sealed value: what an external system encrypted to a published sealing key, which the app
// sends on and can't read. Both of the edge's functions hold it to the same form, with this code.

import { isCanonicalBase64url } from "@repo/cloudfront-js-utils/is-canonical-base64url";

/** The header the app sends a sealed value in. The one `x-flex-` header a caller may send. */
export const SEALED_HEADER = "x-flex-sealed";

/** The header the edge sends the value in, decrypted, to the domain it was sealed for. */
export const UNSEALED_HEADER = "x-flex-unsealed";

/** The longest sealed value the edge reads, in characters. */
export const SEALED_VALUE_MAX_LENGTH = 4096;

/**
 * The encryption context's `purpose`, which every encrypted sealing key is bound to, beside its
 * `kid`. The edge's role may decrypt a sealing key only with it.
 */
export const SEALING_KEY_PURPOSE = "flex-sealing";

/** Why a sealed value isn't one, by its form alone, as a fixed code. */
export type SealedValueRejection = "too_long" | "malformed";

// A compact JWE's parts: the protected header, the encrypted key, the IV, the ciphertext and the
// tag. With the algorithms the platform takes, none is empty.
const PARTS = 5;

/**
 * The five parts of a compact JWE, each base64url as an encoder writes it. Nothing here reads a
 * part: whether it decrypts is left to Lambda@Edge.
 */
export function sealedValueParts(
  value: string,
):
  | { readonly parts: readonly string[] }
  | { readonly reason: SealedValueRejection } {
  if (value.length > SEALED_VALUE_MAX_LENGTH) return { reason: "too_long" };
  const parts = value.split(".");
  if (parts.length !== PARTS || !parts.every(isCanonicalBase64url)) {
    return { reason: "malformed" };
  }
  return { parts };
}
