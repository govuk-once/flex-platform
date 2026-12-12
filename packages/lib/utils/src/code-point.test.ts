import { describe, expect, it } from "vitest";

import { codePoint } from "./code-point.ts";

describe("codePoint", () => {
  it("pads a character in the basic plane to four digits, in uppercase", () => {
    expect(codePoint("\u001b")).toBe("U+001B");
    expect(codePoint("\u202e")).toBe("U+202E");
  });

  it("writes a character beyond the basic plane whole, not as its first surrogate", () => {
    expect(codePoint("\u{e0041}")).toBe("U+E0041");
  });

  it("gives U+0000 for an empty string", () => {
    expect(codePoint("")).toBe("U+0000");
  });
});
