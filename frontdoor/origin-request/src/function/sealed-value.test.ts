import { generateKeyPairSync } from "node:crypto";

import { assert, describe, expect, it } from "vitest";

import {
  bytesOf,
  libraryUnseals,
  seal,
  sealByHand,
  sealingKey,
  type SealingTestKey,
  withHeader,
  withPart,
} from "../../test/sealing.ts";
import { decryptSealedValue, readSealedValue } from "./sealed-value.ts";

// As key rotation makes one: RSA 4096.
const KEY = sealingKey("20261106T120000Z", {}, 4096);

// A value that must reach no log and no error.
const VALUE = "SYNTHETIC_SEALED_VALUE";

const HEADER = {
  alg: "RSA-OAEP-256",
  enc: "A256GCM",
  kid: KEY.kid,
  domain: "udp",
};

// Reads a sealed value sent once for `udp`, and decrypts it: the value, or why it was refused.
function unseal(sealed: string, key: SealingTestKey = KEY, domain = "udp") {
  const read = readSealedValue([{ value: sealed }], domain);
  if ("reason" in read) return read;
  const value = decryptSealedValue(read, key.privateKey);
  return value === undefined
    ? { reason: "undecryptable" }
    : { value: Buffer.from(value) };
}

// The library's own view of a sealed value: what it decrypts it to, or that it refuses it.
async function libraryRefuses(sealed: string, key: SealingTestKey = KEY) {
  try {
    await libraryUnseals(sealed, key);
    return false;
  } catch {
    return true;
  }
}

const flipped = (part: Buffer) => {
  part[0] = (part[0] ?? 0) ^ 1;
  return part;
};

describe("a sealed value", () => {
  it.each<[string, string | Uint8Array]>([
    ["text", VALUE],
    ["one byte", new Uint8Array([0])],
    ["bytes that are no text", new Uint8Array([0, 255, 254, 128, 10, 13, 0])],
    ["a long value", new Uint8Array(2048).fill(7)],
  ])("the library seals is unsealed: %s", async (_, value) => {
    const sealed = await seal(value, KEY);

    expect(unseal(sealed)).toEqual({ value: Buffer.from(bytesOf(value)) });
    expect(await libraryUnseals(sealed, KEY)).toEqual(bytesOf(value));
  });

  it("is read with the key it names, the header's text and each part's bytes", async () => {
    const sealed = await seal(VALUE, KEY);
    const [protectedHeader] = sealed.split(".");

    const read = readSealedValue([{ value: sealed }], "udp");

    assert(!("reason" in read));
    expect(read.kid).toBe(KEY.kid);
    expect(read.protectedHeader).toBe(protectedHeader);
    expect(read.encryptedKey).toHaveLength(512);
    expect(read.iv).toHaveLength(12);
    expect(read.ciphertext).toHaveLength(VALUE.length);
    expect(read.tag).toHaveLength(16);
  });

  it("may say its type and its content's, which are ignored", async () => {
    const sealed = await seal(VALUE, KEY, { typ: "JWE", cty: "text/plain" });

    expect(unseal(sealed)).toEqual({ value: Buffer.from(VALUE) });
  });

  it("sent twice is refused", async () => {
    const sealed = await seal(VALUE, KEY);

    expect(
      readSealedValue([{ value: sealed }, { value: sealed }], "udp"),
    ).toEqual({ reason: "repeated" });
  });

  // The library seals with each, so the header alone is what refuses them.
  it.each([
    ["alg", "RSA-OAEP"],
    ["alg", "RSA-OAEP-384"],
    ["alg", "RSA-OAEP-512"],
    ["enc", "A128GCM"],
    ["enc", "A192GCM"],
    ["enc", "A256CBC-HS512"],
  ])("sealed with %s %s is refused", async (member, algorithm) => {
    const sealed = await seal(VALUE, KEY, { [member]: algorithm });

    expect(unseal(sealed)).toEqual({ reason: "algorithm" });
    expect(await libraryRefuses(sealed)).toBe(true);
  });

  it.each<[string, unknown, string]>([
    ["no alg", { ...HEADER, alg: undefined }, "algorithm"],
    ["an alg that isn't a string", { ...HEADER, alg: 256 }, "algorithm"],
    [
      "the alg in another case",
      { ...HEADER, alg: "rsa-oaep-256" },
      "algorithm",
    ],
    ["no encryption at all", { ...HEADER, alg: "dir" }, "algorithm"],
    ["no enc", { ...HEADER, enc: undefined }, "algorithm"],
    ["an enc list", { ...HEADER, enc: ["A256GCM"] }, "algorithm"],
    ["no kid", { ...HEADER, kid: undefined }, "key_id"],
    ["a kid that isn't a string", { ...HEADER, kid: 20261106 }, "key_id"],
    ["a kid that isn't a key ID", { ...HEADER, kid: "key-1" }, "key_id"],
    ["a kid with more after it", { ...HEADER, kid: `${KEY.kid}\n` }, "key_id"],
    ["no domain", { ...HEADER, domain: undefined }, "domain"],
    ["a domain list", { ...HEADER, domain: ["udp"] }, "domain"],
    ["the domain in another case", { ...HEADER, domain: "UDP" }, "domain"],
    ["zip", { ...HEADER, zip: "DEF" }, "header_member"],
    ["crit", { ...HEADER, crit: ["domain"] }, "header_member"],
    [
      "a member of its sender's own",
      { ...HEADER, purpose: "x" },
      "header_member",
    ],
    ["a key of its own", { ...HEADER, jwk: {} }, "header_member"],
    [
      "where to fetch a key",
      { ...HEADER, jku: "https://example" },
      "header_member",
    ],
    // Written out, since an object literal would set a prototype, not a member.
    [
      "a member named for the prototype",
      `{"alg":"RSA-OAEP-256","enc":"A256GCM","kid":"${KEY.kid}","domain":"udp","__proto__":{}}`,
      "header_member",
    ],
    ["a list", [HEADER], "header"],
    ["text", "RSA-OAEP-256", "header"],
    ["null", "null", "header"],
    ["nothing JSON reads", "{", "header"],
  ])("whose protected header has %s is refused", async (_, header, reason) => {
    const sealed = withHeader(await seal(VALUE, KEY), header);

    expect(unseal(sealed)).toEqual({ reason });
  });

  it("is refused for any domain but the one it was sealed for", async () => {
    const sealed = await seal(VALUE, KEY, { domain: "other" });

    expect(unseal(sealed)).toEqual({ reason: "domain" });
    expect(unseal(sealed, KEY, "other")).toEqual({ value: Buffer.from(VALUE) });
  });

  // Each is refused the one way, and is a value the library refuses too.
  it.each<[string, (sealed: string) => string]>([
    [
      "a member added to its header",
      (sealed) => withHeader(sealed, { ...HEADER, typ: "JWE" }),
    ],
    [
      "its header written again, as the same JSON in another order",
      (sealed) =>
        withHeader(sealed, {
          domain: "udp",
          kid: KEY.kid,
          enc: "A256GCM",
          alg: "RSA-OAEP-256",
        }),
    ],
    [
      "its header written again, as the same JSON with a space",
      (sealed) => withHeader(sealed, JSON.stringify(HEADER).replace(",", ", ")),
    ],
    ["a changed encrypted key", (sealed) => withPart(sealed, 1, flipped)],
    ["a changed IV", (sealed) => withPart(sealed, 2, flipped)],
    ["a changed ciphertext", (sealed) => withPart(sealed, 3, flipped)],
    ["a changed tag", (sealed) => withPart(sealed, 4, flipped)],
    // Its last byte, not its first: a first byte of zero can go without changing the number RSA
    // decrypts, and the library then unseals the value.
    [
      "an encrypted key a byte short",
      (sealed) => withPart(sealed, 1, (part) => part.subarray(0, -1)),
    ],
    [
      "an encrypted key a byte long",
      (sealed) => withPart(sealed, 1, (part) => Buffer.concat([part, part])),
    ],
    [
      "an IV a byte short",
      (sealed) => withPart(sealed, 2, (part) => part.subarray(1)),
    ],
    [
      "an IV of 16 bytes",
      (sealed) =>
        withPart(sealed, 2, (part) => Buffer.concat([part, part.subarray(8)])),
    ],
    [
      "a ciphertext a byte short",
      (sealed) => withPart(sealed, 3, (part) => part.subarray(1)),
    ],
    [
      "a ciphertext a byte long",
      (sealed) =>
        withPart(sealed, 3, (part) => Buffer.concat([part, Buffer.alloc(1)])),
    ],
    [
      "a tag a byte long",
      (sealed) =>
        withPart(sealed, 4, (part) => Buffer.concat([part, Buffer.alloc(1)])),
    ],
    ...[15, 12, 8, 4].map((length): [string, (sealed: string) => string] => [
      `its tag cut to ${String(length)} bytes`,
      (sealed) => withPart(sealed, 4, (part) => part.subarray(0, length)),
    ]),
  ])("with %s is refused, as the library refuses it", async (_, tamper) => {
    const sealed = tamper(await seal(VALUE, KEY));

    expect(unseal(sealed)).toEqual({ reason: "undecryptable" });
    expect(await libraryRefuses(sealed)).toBe(true);
  });

  describe("sealed by hand", () => {
    // Proves the hand's sealing is right, so each refusal below is of what it changed.
    it("is unsealed when sealed as the platform asks", async () => {
      const sealed = sealByHand(VALUE, KEY);

      expect(unseal(sealed)).toEqual({ value: Buffer.from(VALUE) });
      expect(await libraryUnseals(sealed, KEY)).toEqual(bytesOf(VALUE));
    });

    it.each<[string, Parameters<typeof sealByHand>[2]]>([
      ["RSA-OAEP's own hash, SHA-1", { oaepHash: "sha1" }],
      ["a 128-bit content key", { contentKeyBytes: 16 }],
      // A tag AES-GCM itself would take, were the cipher not told its length.
      ["a 12-byte tag", { tagBytes: 12 }],
      ["an 8-byte tag", { tagBytes: 8 }],
    ])("is refused when sealed with %s", async (_, how) => {
      const sealed = sealByHand(VALUE, KEY, how);

      expect(unseal(sealed)).toEqual({ reason: "undecryptable" });
      expect(await libraryRefuses(sealed)).toBe(true);
    });
  });

  it("is refused when sealed to another key under the same ID", async () => {
    const other = sealingKey(KEY.kid, {}, 4096);
    const sealed = await seal(VALUE, other);

    expect(unseal(sealed)).toEqual({ reason: "undecryptable" });
    expect(await libraryRefuses(sealed)).toBe(true);
  });

  it("is refused when the key it is given isn't the size it was sealed to", async () => {
    const smaller = sealingKey(KEY.kid);
    const sealed = await seal(VALUE, KEY);

    expect(unseal(sealed, smaller)).toEqual({ reason: "undecryptable" });
  });

  it("is refused under a key that isn't RSA", async () => {
    const read = readSealedValue([{ value: await seal(VALUE, KEY) }], "udp");
    assert(!("reason" in read));

    expect(
      decryptSealedValue(read, generateKeyPairSync("ed25519").privateKey),
    ).toBeUndefined();
  });

  // The library seals an empty value, and unseals it. The platform refuses it by its form: a
  // value's ciphertext is as long as the value.
  it("that holds nothing is refused", async () => {
    const sealed = await seal(new Uint8Array(), KEY);

    expect(sealed.split(".")[3]).toBe("");
    expect(unseal(sealed)).toEqual({ reason: "malformed" });
    expect(await libraryUnseals(sealed, KEY)).toHaveLength(0);
  });

  // No sealed value that is read has an empty ciphertext. The decryption refuses one all the same.
  it("that decrypts to nothing is refused, whatever read it", () => {
    const [protectedHeader = "", ...parts] = sealByHand("", KEY).split(".");
    const [encryptedKey, iv, ciphertext, tag] = parts.map(
      (part) => new Uint8Array(Buffer.from(part, "base64url")),
    );
    assert(encryptedKey !== undefined && iv !== undefined);
    assert(ciphertext !== undefined && tag !== undefined);

    expect(ciphertext).toHaveLength(0);
    expect(
      decryptSealedValue(
        { kid: KEY.kid, protectedHeader, encryptedKey, iv, ciphertext, tag },
        KEY.privateKey,
      ),
    ).toBeUndefined();
  });

  describe("at the limit", () => {
    // `typ` is ignored, so its length pads a sealed value to an exact size.
    async function sealedOf(length: number): Promise<string> {
      for (let value = 2300; value < 2500; value++) {
        for (let padding = 0; padding < 6; padding++) {
          const sealed = await seal(new Uint8Array(value).fill(1), KEY, {
            typ: "J".repeat(padding),
          });
          if (sealed.length === length) return sealed;
        }
      }
      throw new Error(`no sealed value of ${String(length)} characters`);
    }

    it("of 4,096 characters is unsealed", async () => {
      const sealed = await sealedOf(4096);

      const unsealed = unseal(sealed);

      assert("value" in unsealed);
      expect(unsealed.value.every((byte) => byte === 1)).toBe(true);
      expect(unsealed.value.length).toBeGreaterThan(2300);
    });

    it("a character over is refused, though the library unseals it", async () => {
      const sealed = await sealedOf(4097);

      expect(unseal(sealed)).toEqual({ reason: "too_long" });
      expect(await libraryRefuses(sealed)).toBe(false);
    });
  });
});
