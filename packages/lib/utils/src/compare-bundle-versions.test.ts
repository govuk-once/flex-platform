import { describe, expect, it } from "vitest";

import { compareBundleVersions } from "./compare-bundle-versions.ts";

describe("compareBundleVersions", () => {
  it.each([
    ["1.4.2", "2.0.0"],
    ["1.4.2", "1.5.0"],
    ["1.4.2", "1.4.3"],
    // By number, where text would put 1.10.0 first.
    ["1.9.0", "1.10.0"],
    ["0.0.9", "0.1.0"],
  ])("puts %s before %s", (earlier, later) => {
    expect(compareBundleVersions(earlier, later)).toBeLessThan(0);
    expect(compareBundleVersions(later, earlier)).toBeGreaterThan(0);
  });

  it("finds a version the same as itself", () => {
    expect(compareBundleVersions("1.4.2", "1.4.2")).toBe(0);
  });

  it.each([
    ["the first", "v1.4.2", "1.4.2"],
    ["the second", "1.4.2", "v1.4.2"],
  ])("throws when %s isn't a version", (_, a, b) => {
    expect(() => compareBundleVersions(a, b)).toThrow(
      "isn't a bundle's version",
    );
  });
});
