import { describe, expect, it } from "vitest";

import { activeAt, keyTimesItem, keyTimesOf } from "./key-times.ts";

describe("keyTimesOf", () => {
  it("reads the times an item was written with", () => {
    expect(keyTimesOf(keyTimesItem({ activeFrom: 10 }))).toEqual({
      activeFrom: 10,
    });
    expect(
      keyTimesOf(keyTimesItem({ activeFrom: 10, activeUntil: 20 })),
    ).toEqual({ activeFrom: 10, activeUntil: 20 });
  });

  it.each([
    ["no start", {}],
    ["a start that is not a time", { activeFrom: { N: "-1" } }],
    ["a start that is not a number", { activeFrom: { S: "10" } }],
    [
      "an end that is not a time",
      { activeFrom: { N: "10" }, activeUntil: { N: "10.5" } },
    ],
    [
      "an end that is not a number",
      { activeFrom: { N: "10" }, activeUntil: { S: "20" } },
    ],
    [
      "an end at its start",
      { activeFrom: { N: "10" }, activeUntil: { N: "10" } },
    ],
    [
      "an end before its start",
      { activeFrom: { N: "10" }, activeUntil: { N: "9" } },
    ],
  ])("refuses %s", (_, item) => {
    expect(keyTimesOf(item)).toBeUndefined();
  });
});

describe("activeAt", () => {
  it("is from the start, to the end", () => {
    const times = { activeFrom: 10, activeUntil: 20 };

    expect(activeAt(times, 9)).toBe(false);
    expect(activeAt(times, 10)).toBe(true);
    expect(activeAt(times, 19)).toBe(true);
    expect(activeAt(times, 20)).toBe(false);
  });

  it("has no end until the next key is scheduled", () => {
    expect(activeAt({ activeFrom: 10 }, Number.MAX_SAFE_INTEGER)).toBe(true);
  });
});
