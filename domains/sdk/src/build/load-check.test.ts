import { describe, expect, it, vi } from "vitest";

import { checkFunctionLoads } from "./load-check.ts";

describe("checkFunctionLoads", () => {
  it("passes CommonJS that loads", async () => {
    await expect(
      checkFunctionLoads(
        'if (typeof require !== "function") throw new Error();\nexports.handler = async () => ({});\n',
      ),
    ).resolves.toBeUndefined();
  });

  it("loads without the environment it was built in", async () => {
    vi.stubEnv("FLEX_ENVIRONMENT", "development");

    await expect(
      checkFunctionLoads(
        'if (process.env.FLEX_ENVIRONMENT !== undefined) throw new Error("an environment");\n',
      ),
    ).resolves.toBeUndefined();

    vi.unstubAllEnvs();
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

  it("fails with what the process wrote, when the code throws as it loads", async () => {
    await expect(
      checkFunctionLoads('throw new Error("domain: refused");\n'),
    ).rejects.toThrow(
      /^The domain's function failed to load:\n[\s\S]*domain: refused/,
    );
  });

  it("fails code that does not finish loading in the time allowed", async () => {
    await expect(checkFunctionLoads("for (;;) {}\n", 200)).rejects.toThrow(
      "The domain's function did not finish loading in the time allowed.",
    );
  });
});
