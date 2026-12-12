import { generateKeyPairSync } from "node:crypto";

import type { KeyTableItem } from "@repo/key-tables/item";
import { KeysRefused } from "@repo/key-tables/keys-refused";
import { assert, describe, expect, it } from "vitest";

import {
  der,
  keyItem,
  revokedItem,
  rsaPublicKey,
  VERSION_ITEM,
} from "../../test/items.ts";
import { currentKeys } from "./keys.ts";

const NOW = 1_800_000_000;
const DAY = 24 * 60 * 60;

const STOPPED = "20260801T120000Z";
const CURRENT = "20261030T120000Z";
const SCHEDULED = "20261030T121500Z";

const KEY = rsaPublicKey();

function refusal(items: readonly KeyTableItem[]): string {
  try {
    currentKeys(items, NOW);
  } catch (error) {
    assert.instanceOf(error, KeysRefused);
    return error.reason;
  }
  return "not refused";
}

describe("currentKeys", () => {
  it("gives a key that has started and not stopped as a JWK to encrypt to, under its key ID", () => {
    const [jwk, ...others] = currentKeys(
      [keyItem(CURRENT, KEY, NOW - DAY, NOW + DAY)],
      NOW,
    );

    expect(others).toEqual([]);
    expect(jwk).toEqual({
      ...KEY.export({ format: "jwk" }),
      kid: CURRENT,
      use: "enc",
      alg: "RSA-OAEP-256",
    });
    expect(Object.keys(jwk ?? {})).toEqual([
      "kty",
      "n",
      "e",
      "kid",
      "use",
      "alg",
    ]);
    expect(jwk?.kty).toBe("RSA");
  });

  it("gives a key with no end, which no key is scheduled after yet", () => {
    expect(
      currentKeys([keyItem(CURRENT, KEY, NOW - DAY)], NOW).map(
        ({ kid }) => kid,
      ),
    ).toEqual([CURRENT]);
  });

  it("leaves out a key made ahead of its start, until it starts", () => {
    const items = [
      keyItem(CURRENT, KEY, NOW - DAY, NOW + DAY),
      keyItem(SCHEDULED, rsaPublicKey(), NOW + DAY),
    ];

    expect(currentKeys(items, NOW).map(({ kid }) => kid)).toEqual([CURRENT]);
    expect(currentKeys(items, NOW + DAY - 1).map(({ kid }) => kid)).toEqual([
      CURRENT,
    ]);
    expect(currentKeys(items, NOW + DAY).map(({ kid }) => kid)).toEqual([
      SCHEDULED,
    ]);
  });

  it("leaves out a key that has stopped, though rotation still holds it", () => {
    const items = [
      keyItem(STOPPED, rsaPublicKey(), NOW - 91 * DAY, NOW - DAY),
      keyItem(CURRENT, KEY, NOW - DAY),
    ];

    expect(currentKeys(items, NOW).map(({ kid }) => kid)).toEqual([CURRENT]);
  });

  it("passes over a revoked key's record and the version item", () => {
    const items = [
      VERSION_ITEM,
      revokedItem(STOPPED, NOW - 60),
      keyItem(CURRENT, KEY, NOW - DAY),
    ];

    expect(currentKeys(items, NOW).map(({ kid }) => kid)).toEqual([CURRENT]);
  });

  it("gives the keys by key ID, whatever order the table gave them in", () => {
    const other = "20261029T120000Z";
    const items = [
      keyItem(CURRENT, KEY, NOW - DAY),
      keyItem(other, rsaPublicKey(), NOW - 2 * DAY),
    ];

    expect(currentKeys(items, NOW).map(({ kid }) => kid)).toEqual([
      other,
      CURRENT,
    ]);
  });

  it("gives nothing for a table that holds no key", () => {
    expect(currentKeys([], NOW)).toEqual([]);
    expect(currentKeys([VERSION_ITEM], NOW)).toEqual([]);
  });

  // The table was not written as rotation writes it, so nothing in it is published: a good key
  // beside the item is refused with it.
  describe("refuses the read whole", () => {
    const good = keyItem(CURRENT, KEY, NOW - DAY);

    it.each([
      ["with no key ID", { publicKey: { B: der(KEY) } }],
      ["whose key ID is not one", { ...good, keyId: { S: "current" } }],
      ["whose key ID is not a string", { ...good, keyId: { N: "1" } }],
    ])("for an item %s", (_, item) => {
      expect(refusal([good, item])).toBe("item_without_key_id");
    });

    it.each([
      ["with no public key", { keyId: { S: STOPPED }, activeFrom: { N: "1" } }],
      [
        "whose public key is not a key",
        { ...good, publicKey: { B: new Uint8Array([1, 2, 3]) } },
      ],
      [
        "whose public key is not RSA",
        {
          ...good,
          publicKey: { B: der(generateKeyPairSync("ed25519").publicKey) },
        },
      ],
      ["whose public key is not bytes", { ...good, publicKey: { S: "a key" } }],
      ["with no start", { keyId: { S: STOPPED }, publicKey: { B: der(KEY) } }],
      ["whose start is not a time", { ...good, activeFrom: { N: "-1" } }],
      ["whose start is not a number", { ...good, activeFrom: { S: "1" } }],
      ["whose end is not a time", { ...good, activeUntil: { N: "1.5" } }],
      [
        "that stops before it starts",
        { ...good, activeUntil: { N: String(NOW - 2 * DAY) } },
      ],
    ])("for an item %s", (_, item) => {
      expect(refusal([good, { ...item, keyId: { S: STOPPED } }])).toBe(
        "item_not_a_key",
      );
    });

    it("for a revoked key's record that holds a key", () => {
      expect(
        refusal([good, { ...good, revokedAt: { N: String(NOW - 60) } }]),
      ).toBe("revoked_item_with_key");
    });

    it("for an item it can't read whose key would not have been used", () => {
      expect(
        refusal([
          good,
          {
            ...keyItem(STOPPED, KEY, NOW - 2 * DAY, NOW - DAY),
            publicKey: { B: new Uint8Array() },
          },
        ]),
      ).toBe("item_not_a_key");
    });
  });
});
