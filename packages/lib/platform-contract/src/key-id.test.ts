import { describe, expect, it } from "vitest";

import { isKeyId, keyIdFor } from "./key-id.ts";

describe("keyIdFor", () => {
  it("names the time, so IDs sort by age", () => {
    const kid = keyIdFor(new Date("2026-11-06T12:34:56.789Z"));
    expect(kid).toBe("20261106T123456Z");
    expect(isKeyId(kid)).toBe(true);
    expect([keyIdFor(new Date("2026-11-13T00:00:00Z")), kid].sort()).toEqual([
      kid,
      "20261113T000000Z",
    ]);
  });
});

describe("isKeyId", () => {
  it("takes the UTC time a key was made", () => {
    expect(isKeyId("20261106T123456Z")).toBe(true);
  });

  it.each([
    "",
    "20261106T1234Z",
    "../20261106T123456Z",
    "20261106t123456z",
    "20261106T123456Z\n",
  ])("refuses %j", (kid) => {
    expect(isKeyId(kid)).toBe(false);
  });
});
