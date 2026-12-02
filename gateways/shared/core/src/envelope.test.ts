import { describe, expect, it } from "vitest";

import { isSecureClaim, SECURE_CLAIMS } from "./index.ts";

describe("isSecureClaim", () => {
  it("accepts every claim the caller token carries", () => {
    expect(SECURE_CLAIMS.every(isSecureClaim)).toBe(true);
  });

  it("refuses anything else, including a prototype member's name", () => {
    for (const value of [
      "sub",
      "",
      "constructor",
      "toString",
      1,
      null,
      undefined,
    ]) {
      expect(isSecureClaim(value)).toBe(false);
    }
  });
});
