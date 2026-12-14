// A sealed value: a compact JWE an external system encrypted to a published sealing key, which
// the app sends as `x-flex-sealed`. This reads one, holds its protected header to the platform's
// rules, and decrypts it with a sealing key.
//
// Written on Node's crypto alone. The edge takes one key algorithm and one content algorithm, both
// fixed here, so nothing the header says chooses how a value is decrypted.

import {
  constants,
  createDecipheriv,
  type KeyObject,
  privateDecrypt,
  randomBytes,
} from "node:crypto";

import { jwtSegmentObject } from "@repo/cloudfront-js-utils/jwt-segment-object";
import {
  sealedValueParts,
  type SealedValueRejection,
} from "@repo/frontdoor-shared/sealed-value";
import { isKeyId } from "@repo/platform-contract/key-id";

/** RSA-OAEP with SHA-256, for the content key, and AES-256 in GCM, for the value. */
const KEY_ALGORITHM = "RSA-OAEP-256";
const CONTENT_ALGORITHM = "A256GCM";

// What the two algorithms fix, in bytes.
const CONTENT_KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;

// Every member the protected header holds, and the two it may hold, which are ignored.
const REQUIRED_MEMBERS = new Set(["alg", "enc", "kid", "domain"]);
const IGNORED_MEMBERS = new Set(["typ", "cty"]);

/** Why a sealed value was refused, as a fixed code. Never text from the value. */
export type SealedRejectionReason =
  | SealedValueRejection
  | "repeated"
  | "header"
  | "header_member"
  | "algorithm"
  | "key_id"
  | "domain"
  | "unknown_key"
  | "key_not_started"
  | "undecryptable";

/** A sealed value that has the form of one, for the domain it was sent to. Nothing is decrypted. */
export interface SealedValue {
  /** The sealing key it names, which has a key ID's form and may not exist. */
  readonly kid: string;
  /** The protected header's text exactly as it was sent, which is what the tag covers. */
  readonly protectedHeader: string;
  readonly encryptedKey: Uint8Array;
  readonly iv: Uint8Array;
  readonly ciphertext: Uint8Array;
  readonly tag: Uint8Array;
}

/**
 * Reads a request's `x-flex-sealed` values as one sealed value for `domain`, the domain the
 * request is routed to. It reads no key: every check here is of the value alone.
 */
export function readSealedValue(
  values: readonly { readonly value: string }[],
  domain: string,
): SealedValue | { readonly reason: SealedRejectionReason } {
  const [only] = values;
  if (values.length !== 1 || only === undefined) return { reason: "repeated" };
  const split = sealedValueParts(only.value);
  if ("reason" in split) return split;
  const [protectedHeader, encryptedKey, iv, ciphertext, tag] = split.parts;
  if (
    protectedHeader === undefined ||
    encryptedKey === undefined ||
    iv === undefined ||
    ciphertext === undefined ||
    tag === undefined
  ) {
    return { reason: "malformed" };
  }

  const header = jwtSegmentObject(protectedHeader);
  if (header === undefined) return { reason: "header" };
  // Only the header's own members, each by name: `zip`, `crit` and anything else refuses it.
  const members = Object.keys(header);
  if (
    members.some(
      (name) => !REQUIRED_MEMBERS.has(name) && !IGNORED_MEMBERS.has(name),
    )
  ) {
    return { reason: "header_member" };
  }
  const { alg, enc, kid } = header;
  if (alg !== KEY_ALGORITHM || enc !== CONTENT_ALGORITHM) {
    return { reason: "algorithm" };
  }
  // Its form, before it is looked up or logged.
  if (typeof kid !== "string" || !isKeyId(kid)) return { reason: "key_id" };
  // A value sealed for one domain is never given to another.
  if (header.domain !== domain) return { reason: "domain" };

  const bytes = (part: string) =>
    new Uint8Array(Buffer.from(part, "base64url"));
  return {
    kid,
    protectedHeader,
    encryptedKey: bytes(encryptedKey),
    iv: bytes(iv),
    ciphertext: bytes(ciphertext),
    tag: bytes(tag),
  };
}

/**
 * The value, decrypted with `key`, or undefined when it doesn't decrypt. Every failure is that one
 * answer: a wrong length, RSA's refusal of the encrypted key, a tag that doesn't match, and an
 * empty value.
 */
export function decryptSealedValue(
  sealed: SealedValue,
  key: KeyObject,
): Uint8Array | undefined {
  // Each length is what its algorithm fixes, checked before the part is used.
  const modulusBytes = (key.asymmetricKeyDetails?.modulusLength ?? 0) / 8;
  if (
    sealed.encryptedKey.length !== modulusBytes ||
    sealed.iv.length !== IV_BYTES ||
    sealed.tag.length !== TAG_BYTES
  ) {
    return undefined;
  }

  const contentKey = decryptContentKey(sealed.encryptedKey, key);
  // An encrypted key RSA refuses goes on with a key made up for it, and fails at the tag, as RFC
  // 7516 section 11.5 asks: how long a refusal takes then says nothing of why.
  const decipher = createDecipheriv(
    "aes-256-gcm",
    contentKey ?? randomBytes(CONTENT_KEY_BYTES),
    sealed.iv,
    // Told, so a shortened tag is never one it accepts.
    { authTagLength: TAG_BYTES },
  );
  decipher.setAAD(Buffer.from(sealed.protectedHeader, "ascii"));
  decipher.setAuthTag(sealed.tag);
  try {
    const value = Buffer.concat([
      decipher.update(sealed.ciphertext),
      decipher.final(),
    ]);
    if (contentKey === undefined || value.length === 0) return undefined;
    return new Uint8Array(value);
  } catch {
    return undefined;
  }
}

// The content key, or undefined when RSA refuses the encrypted key or gives a key of another
// length.
function decryptContentKey(
  encryptedKey: Uint8Array,
  key: KeyObject,
): Uint8Array | undefined {
  try {
    const contentKey = privateDecrypt(
      { key, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" },
      encryptedKey,
    );
    return contentKey.length === CONTENT_KEY_BYTES ? contentKey : undefined;
  } catch {
    return undefined;
  }
}
