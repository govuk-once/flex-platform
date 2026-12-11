import { describe, expect, it } from "vitest";

import { isBundleVersion } from "./is-bundle-version.ts";

describe("isBundleVersion", () => {
  it.each(["0.0.0", "1.4.2", "10.20.30", "999999999.999999999.999999999"])(
    "takes %s",
    (value) => {
      expect(isBundleVersion(value)).toBe(true);
    },
  );

  it.each([
    ["nothing", ""],
    ["two parts", "1.4"],
    ["four parts", "1.4.2.0"],
    ["an empty part", "1..2"],
    ["a leading zero", "1.04.2"],
    ["a v", "v1.4.2"],
    ["a pre-release", "1.4.2-rc.1"],
    ["build metadata", "1.4.2+abc"],
    ["a part of ten digits", "1000000000.0.0"],
    ["a space", " 1.4.2"],
    ["a sign", "1.-4.2"],
    ["digits of another script", "1.٤.2"],
  ])("refuses %s", (_, value) => {
    expect(isBundleVersion(value)).toBe(false);
  });
});
