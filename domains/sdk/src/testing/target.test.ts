import { afterEach, describe, expect, it, vi } from "vitest";

import { testTarget } from "./target.ts";

describe("testTarget", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("is the deployed domain once the test action sets the pipeline API's address", () => {
    expect(
      testTarget({
        FLEX_TEST_PIPELINE_API: "https://sandbox.flex-shared.example/ci",
      }),
    ).toBe("deployed");
  });

  it("is this process without it, or with it empty, as the client takes it", () => {
    expect(testTarget({})).toBe("in-process");
    expect(testTarget({ FLEX_TEST_PIPELINE_API: "" })).toBe("in-process");
  });

  // A test runner's configuration imports it, and decides from it which files run.
  it("reads the process's environment when asked, not as the module loads", async () => {
    vi.stubEnv(
      "FLEX_TEST_PIPELINE_API",
      "https://sandbox.flex-shared.example/ci",
    );
    vi.resetModules();
    const loaded = await import("./target.ts");
    vi.unstubAllEnvs();
    vi.stubEnv("FLEX_TEST_PIPELINE_API", "");

    expect(loaded.testTarget()).toBe("in-process");
  });
});
