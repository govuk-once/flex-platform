import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assert, describe, expect, it } from "vitest";

import { STAGES } from "../src/config/stages.ts";
import { waveOutputs } from "../src/deploy-waves.ts";
import { inventory } from "../src/inventory.ts";
import { synthesizedStage } from "../test/helpers.ts";

const TSX_CLI = createRequire(import.meta.url).resolve("tsx/cli");
const PACKAGE_DIR = new URL("..", import.meta.url).pathname;

function run(
  args: readonly string[],
): Promise<{ failed: boolean; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [TSX_CLI, "bin/deploy-waves.ts", ...args],
      { cwd: PACKAGE_DIR },
      (error, _stdout, stderr) => {
        resolve({ failed: error !== null, stderr });
      },
    );
  });
}

describe("bin/deploy-waves.ts", () => {
  // The script names a stage in config, so it runs on a committed one. What the plan holds is
  // waveOutputs' to test.
  it("appends the plan of the stage it is given to the output file", async () => {
    const [stage] = STAGES;
    assert(stage !== undefined);
    const assembly = synthesizedStage(stage);
    const output = join(mkdtempSync(join(tmpdir(), "deploy-waves-")), "output");

    const result = await run([stage.name, assembly.directory, output]);

    expect(result).toEqual({ failed: false, stderr: "" });
    expect(readFileSync(output, "utf8")).toBe(
      waveOutputs(stage, inventory(assembly)),
    );
  });

  it("refuses a stage config does not have", async () => {
    const result = await run(["no-such-stage", "cdk.out", "output"]);

    expect(result.failed).toBe(true);
    expect(result.stderr).toContain('Unknown stage "no-such-stage"');
  });

  it("refuses to run without its arguments", async () => {
    const result = await run([]);

    expect(result.failed).toBe(true);
    expect(result.stderr).toContain("Usage: deploy-waves.ts");
  });
});
