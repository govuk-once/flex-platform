import { describe, expect, it } from "vitest";

import { readEnvironment } from "./environment.ts";

describe("readEnvironment", () => {
  it("returns the environment the deployment names", () => {
    expect(readEnvironment({ FLEX_ENVIRONMENT: "development" })).toBe(
      "development",
    );
  });

  it.each([
    ["unset", undefined],
    ["blank", "  "],
  ])("refuses to start with FLEX_ENVIRONMENT %s", (_, value) => {
    expect(() => readEnvironment({ FLEX_ENVIRONMENT: value })).toThrow(
      "Environment variable FLEX_ENVIRONMENT must be set",
    );
  });
});
