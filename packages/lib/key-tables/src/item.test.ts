import { describe, expect, it } from "vitest";

import { keyTableKey, wholeNumber } from "./item.ts";

describe("wholeNumber", () => {
  it.each([
    ["0", 0],
    ["1", 1],
    ["1794000000", 1_794_000_000],
  ])("reads %j", (text, number) => {
    expect(wholeNumber({ N: text })).toBe(number);
  });

  it.each([
    ["a negative number", { N: "-1" }],
    ["a fraction", { N: "1.5" }],
    ["a number too large to hold exactly", { N: "9007199254740993" }],
    ["text that is no number", { N: "soon" }],
    ["a string", { S: "1" }],
    ["nothing", undefined],
  ])("refuses %s", (_, value) => {
    expect(wholeNumber(value)).toBeUndefined();
  });
});

describe("keyTableKey", () => {
  it("names an item by its key ID", () => {
    expect(keyTableKey("20261106T120000Z")).toEqual({
      keyId: { S: "20261106T120000Z" },
    });
  });
});
