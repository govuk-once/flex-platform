import { describe, expect, it } from "vitest";

import { OUTPUT_FD, runInOwnProcess } from "./own-process.ts";

const FAILURES = {
  timedOut: "The code did not finish in the time allowed.",
  failed: "The code failed",
};

describe("runInOwnProcess", () => {
  it("returns what the code wrote to its output, and nothing it printed", async () => {
    const written = await runInOwnProcess(
      `console.log("printed");\nrequire("node:fs").writeSync(${OUTPUT_FD}, "written");\n`,
      FAILURES,
    );

    expect(written).toBe("written");
  });

  it("returns nothing for code that wrote nothing", async () => {
    await expect(runInOwnProcess("", FAILURES)).resolves.toBe("");
  });

  // Far more than the pipe holds, all of it written before the process ends.
  it("returns the whole of an output larger than the pipe holds", async () => {
    const written = await runInOwnProcess(
      `require("node:fs").writeSync(${OUTPUT_FD}, "é".repeat(2_000_000));\n`,
      FAILURES,
    );

    expect(written).toBe("é".repeat(2_000_000));
  });

  it("fails with what the code wrote to standard error", async () => {
    await expect(
      runInOwnProcess(
        'require("node:fs").writeSync(2, "a problem\\n");\nprocess.exit(1);\n',
        FAILURES,
      ),
    ).rejects.toThrow(/^The code failed:\na problem$/);
  });

  it("fails code still running once the time allowed has passed", async () => {
    await expect(
      runInOwnProcess("for (;;) {}\n", FAILURES, 200),
    ).rejects.toThrow(/^The code did not finish in the time allowed\.$/);
  });
});
