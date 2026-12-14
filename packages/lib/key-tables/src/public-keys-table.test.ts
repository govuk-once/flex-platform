import { assert, describe, expect, it } from "vitest";

import type { KeyTableItem } from "./item.ts";
import { KeysRefused } from "./keys-refused.ts";
import {
  type PublicKey,
  publicKeyItem,
  readPublicKeys,
  revokedKeyItem,
  VERSION_ITEM,
  versionItem,
  versionUnchanged,
} from "./public-keys-table.ts";

const KEY: PublicKey = {
  keyId: "20261106T120000Z",
  publicKey: new Uint8Array([1, 2, 3]),
  activeFrom: 100,
  activeUntil: 200,
};
const NEXT: PublicKey = {
  keyId: "20261113T120000Z",
  publicKey: new Uint8Array([4, 5, 6]),
  activeFrom: 200,
};
const REVOKED = { keyId: "20261030T120000Z", revokedAt: 150 };

function refusal(items: readonly KeyTableItem[]): string {
  try {
    readPublicKeys(items);
  } catch (error) {
    assert.instanceOf(error, KeysRefused);
    return error.reason;
  }
  throw new Error("The table was read");
}

describe("the public keys table", () => {
  // Every item is written by a function here and read by one here, so a reader takes exactly
  // what rotation writes.
  it("reads back what was written to it", () => {
    const items = [
      versionItem(7),
      publicKeyItem(KEY),
      publicKeyItem(NEXT),
      revokedKeyItem(REVOKED),
    ];

    expect(readPublicKeys(items)).toEqual({
      version: 7,
      keys: [KEY, NEXT],
      revoked: [REVOKED],
    });
  });

  it("writes only a public key's own fields, whatever else the key holds", () => {
    const held = { ...KEY, privateKey: new Uint8Array([9]) };

    expect(publicKeyItem(held)).toEqual({
      keyId: { S: KEY.keyId },
      publicKey: { B: KEY.publicKey },
      activeFrom: { N: "100" },
      activeUntil: { N: "200" },
    });
  });

  it("is at version 0 with no version item", () => {
    expect(readPublicKeys([])).toEqual({ version: 0, keys: [], revoked: [] });
  });

  it("names the version item with what is never a key ID", () => {
    expect(versionItem(1)).toEqual({
      keyId: { S: VERSION_ITEM },
      version: { N: "1" },
    });
  });

  describe("refuses the read whole", () => {
    const good = publicKeyItem(KEY);
    const other = "20261101T120000Z";

    it.each([
      ["with no count", { keyId: { S: VERSION_ITEM } }],
      ["whose count is 0", versionItem(0)],
      [
        "whose count is not a number",
        { ...versionItem(1), version: { S: "1" } },
      ],
      ["whose count is negative", { ...versionItem(1), version: { N: "-1" } }],
    ])("for a version item %s", (_, item) => {
      expect(refusal([good, item])).toBe("item_not_a_version");
    });

    it.each([
      ["with no key ID", { publicKey: { B: KEY.publicKey } }],
      ["whose key ID is not one", { ...good, keyId: { S: "current" } }],
      ["whose key ID is not a string", { ...good, keyId: { N: "1" } }],
    ])("for an item %s", (_, item) => {
      expect(refusal([good, item])).toBe("item_without_key_id");
    });

    it.each([
      ["with no public key", { activeFrom: { N: "1" } }],
      ["whose public key is not bytes", { ...good, publicKey: { S: "a key" } }],
      ["with no start", { publicKey: { B: KEY.publicKey } }],
      ["whose start is not a time", { ...good, activeFrom: { N: "-1" } }],
      ["whose end is not a time", { ...good, activeUntil: { N: "1.5" } }],
      ["that stops before it starts", { ...good, activeUntil: { N: "99" } }],
    ])("for an item %s", (_, item) => {
      expect(refusal([good, { ...item, keyId: { S: other } }])).toBe(
        "item_not_a_key",
      );
    });

    it("for a revoked key's record that holds a key", () => {
      expect(refusal([{ ...good, revokedAt: { N: "150" } }])).toBe(
        "revoked_item_with_key",
      );
    });

    it.each([
      ["is not a time", { N: "-1" }],
      ["is not a number", { S: "150" }],
    ])("for a revoked key's record whose time %s", (_, revokedAt) => {
      expect(refusal([good, { keyId: { S: other }, revokedAt }])).toBe(
        "revoked_item_without_time",
      );
    });
  });
});

describe("versionUnchanged", () => {
  it("asks that there is no version item, for a table that has never changed", () => {
    expect(versionUnchanged(0)).toEqual({
      ConditionExpression: "attribute_not_exists(keyId)",
    });
  });

  it("asks that the version item still holds the version seen", () => {
    expect(versionUnchanged(7)).toEqual({
      ConditionExpression: "version = :seen",
      ExpressionAttributeValues: { ":seen": { N: "7" } },
    });
  });
});
