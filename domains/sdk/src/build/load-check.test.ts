import { afterEach, describe, expect, it, vi } from "vitest";

import { checkFunctionLoads } from "./load-check.ts";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("checkFunctionLoads", () => {
  it("passes CommonJS that loads", async () => {
    await expect(
      checkFunctionLoads(
        'if (typeof require !== "function") throw new Error();\nexports.handler = async () => ({});\n',
      ),
    ).resolves.toBeUndefined();
  });

  it("loads without the environment it was built in, with a stand-in for the environment's name", async () => {
    vi.stubEnv("FLEX_ENVIRONMENT", "development");
    vi.stubEnv("FLEX_BUILD_ONLY", "set");

    await expect(
      checkFunctionLoads(
        'if (process.env.FLEX_ENVIRONMENT !== "load-check") throw new Error("not the stand-in");\n' +
          'if (process.env.FLEX_BUILD_ONLY !== undefined) throw new Error("the build\'s environment");\n',
      ),
    ).resolves.toBeUndefined();
  });

  it("passes a function that needs the environment's name to load", async () => {
    await expect(
      checkFunctionLoads(
        'if (!process.env.FLEX_ENVIRONMENT) throw new Error("no environment");\nexports.handler = async () => ({});\n',
      ),
    ).resolves.toBeUndefined();
  });

  // Far more than the pipe holds, which a process whose output was read and not drained would
  // stop on.
  it("passes code that logs as it loads", async () => {
    await expect(
      checkFunctionLoads(
        'for (let i = 0; i < 20000; i++) console.log("x".repeat(100));\n',
      ),
    ).resolves.toBeUndefined();
  });

  it("passes code that leaves a timer running once it has loaded", async () => {
    await expect(
      checkFunctionLoads("setInterval(() => {}, 1000);\n", 2000),
    ).resolves.toBeUndefined();
  });

  it.each([
    {
      ending: "throws",
      code: 'throw new Error("domain: refused");\n',
      refusal: /^The domain's function failed to load:\n[\s\S]*domain: refused/,
    },
    {
      ending: "ends on a signal",
      code: 'process.kill(process.pid, "SIGABRT");\n',
      refusal: /^The domain's function failed to load \(SIGABRT\):/,
    },
  ])("fails code that $ending as it loads", async ({ code, refusal }) => {
    await expect(checkFunctionLoads(code)).rejects.toThrow(refusal);
  });

  it.each([
    { hangs: "loops", code: "for (;;) {}\n" },
    {
      hangs: "loops, exiting cleanly on SIGTERM",
      code: 'process.on("SIGTERM", () => process.exit(0));\nfor (;;) {}\n',
    },
  ])(
    "fails code that $hangs, once the time allowed has passed",
    async ({ code }) => {
      await expect(checkFunctionLoads(code, 200)).rejects.toThrow(
        "The domain's function did not finish loading in the time allowed.",
      );
    },
  );
});
