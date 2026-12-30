import { describe, expect, it } from "vitest";

import { hiddenCharacter } from "./hidden-character.ts";

describe("hiddenCharacter", () => {
  it.each([
    ["a control character", "\u0007"],
    ["a line break", "\n"],
    ["a format character", "\u202E"],
    ["a line separator", "\u2028"],
    ["a variation selector", "\uFE0F"],
    ["a supplementary variation selector", "\u{E0100}"],
    ["the combining grapheme joiner", "\u034F"],
    ["a Hangul filler", "\u3164"],
    ["a halfwidth Hangul filler", "\uFFA0"],
    ["the blank braille pattern", "\u2800"],
    ["a no-break space", "\u00A0"],
    ["an ideographic space", "\u3000"],
  ])("finds %s", (_what, hidden) => {
    expect(hiddenCharacter(`a ${hidden}b`)).toBe(hidden);
  });

  it("finds none in text that displays, in any script", () => {
    expect(
      hiddenCharacter("Trwydded yrru — 運転免許 한국어 e\u0301 ⠇ 🚗"),
    ).toBeUndefined();
  });
});
