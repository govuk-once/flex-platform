import { assert, describe, expect, it } from "vitest";

import type { KeyTableItem } from "./item.ts";
import { KeysRefused } from "./keys-refused.ts";
import {
  type PrivateKey,
  privateKeyContext,
  privateKeyItem,
  readPrivateKeys,
} from "./private-keys-table.ts";

const KEY: PrivateKey = {
  keyId: "20261106T120000Z",
  privateKey: new Uint8Array([1, 2, 3]),
  activeFrom: 100,
  activeUntil: 200,
};
const NEXT: PrivateKey = {
  keyId: "20261113T120000Z",
  privateKey: new Uint8Array([4, 5, 6]),
  activeFrom: 200,
};

function refusal(items: readonly KeyTableItem[]): string {
  try {
    readPrivateKeys(items);
  } catch (error) {
    assert.instanceOf(error, KeysRefused);
    return error.reason;
  }
  throw new Error("The table was read");
}

describe("the private keys table", () => {
  it("reads back what was written to it", () => {
    expect(
      readPrivateKeys([privateKeyItem(KEY), privateKeyItem(NEXT)]),
    ).toEqual([KEY, NEXT]);
  });

  it("writes only a private key's own fields, whatever else the key holds", () => {
    const held = { ...NEXT, publicKey: new Uint8Array([9]) };

    expect(privateKeyItem(held)).toEqual({
      keyId: { S: NEXT.keyId },
      privateKey: { B: NEXT.privateKey },
      activeFrom: { N: "200" },
    });
  });

  it("holds nothing when it has no item", () => {
    expect(readPrivateKeys([])).toEqual([]);
  });

  describe("refuses the read whole", () => {
    const good = privateKeyItem(KEY);

    it.each([
      ["with no key ID", { privateKey: { B: KEY.privateKey } }],
      ["whose key ID is not one", { ...good, keyId: { S: "#version" } }],
    ])("for an item %s", (_, item) => {
      expect(refusal([good, item])).toBe("item_without_key_id");
    });

    it.each([
      ["with no private key", { ...good, privateKey: { S: "a key" } }],
      ["with no start", { keyId: good.keyId, privateKey: good.privateKey }],
      ["whose start is not a time", { ...good, activeFrom: { N: "-1" } }],
      ["that stops before it starts", { ...good, activeUntil: { N: "99" } }],
    ])("for an item %s", (_, item) => {
      expect(refusal([good, item as KeyTableItem])).toBe("item_not_a_key");
    });
  });
});

describe("privateKeyContext", () => {
  it("binds a key to its kind's purpose and its own ID", () => {
    expect(privateKeyContext("flex-sealing", KEY.keyId)).toEqual({
      purpose: "flex-sealing",
      kid: KEY.keyId,
    });
  });
});
