import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * Gives a run a temporary directory of its own, and deletes it when the run ends. CDK leaves every
 * synth's output in the temporary directory, and never removes it.
 */
export default function setup(): () => void {
  const before = process.env["TMPDIR"];
  const directory = mkdtempSync(path.join(tmpdir(), "flex-test-"));
  // `tmpdir()` reads it, in the workers and in any process a test starts.
  process.env["TMPDIR"] = directory;

  const remove = () => {
    rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
  };
  // Vitest doesn't run the teardown when the run is interrupted.
  process.once("exit", remove);

  return () => {
    process.off("exit", remove);
    if (before === undefined) delete process.env["TMPDIR"];
    else process.env["TMPDIR"] = before;
    remove();
  };
}
