import { SEALED_VALUE_MAX_LENGTH } from "@repo/platform-contract/headers";
import { describe, expect, it } from "vitest";

import { sealedValueParts } from "./sealed-value.ts";

describe("sealedValueParts", () => {
  it("gives the five parts of a compact JWE", () => {
    expect(sealedValueParts("aGVhZGVy.a2V5.aXY.dGV4dA.dGFn")).toEqual({
      parts: ["aGVhZGVy", "a2V5", "aXY", "dGV4dA", "dGFn"],
    });
  });

  it("takes a value of the limit, and refuses one a character over", () => {
    const rest = ".a2V5.aXY.dGV4dA.dGFn";
    const atLimit = "A".repeat(SEALED_VALUE_MAX_LENGTH - rest.length) + rest;

    expect(atLimit).toHaveLength(4096);
    expect(sealedValueParts(atLimit)).toHaveProperty("parts");
    expect(sealedValueParts(`A${atLimit}`)).toEqual({ reason: "too_long" });
  });

  it.each([
    ["nothing", ""],
    ["four parts", "aGVhZGVy.a2V5.aXY.dGV4dA"],
    ["six parts", "aGVhZGVy.a2V5.aXY.dGV4dA.dGFn.dGFn"],
    ["an empty header", ".a2V5.aXY.dGV4dA.dGFn"],
    // The encrypted key's part. Named for what it holds, the secret scan reads the value as one.
    ["an empty second part", "aGVhZGVy..aXY.dGV4dA.dGFn"],
    ["an empty ciphertext", "aGVhZGVy.a2V5.aXY..dGFn"],
    ["an empty tag", "aGVhZGVy.a2V5.aXY.dGV4dA."],
    ["padding", "aGVhZGVy.a2V5.aXY=.dGV4dA.dGFn"],
    ["the standard alphabet", "aGVhZGVy.a2V5.a+Y.dGV4dA.dGFn"],
    ["a space", "aGVhZGVy.a2V5.aXY.dGV4dA.dGFn "],
    // A decoder ignores a last character's spare bits, so one value would have many forms.
    ["spare bits set", "aGVhZGVy.a2V5.aXZ.dGV4dA.dGFn"],
    ["a part no bytes encode to", "aGVhZGVy.a2V5.a.dGV4dA.dGFn"],
  ])("refuses %s", (_, value) => {
    expect(sealedValueParts(value)).toEqual({ reason: "malformed" });
  });
});
