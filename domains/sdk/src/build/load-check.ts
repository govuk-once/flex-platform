// Loads the function as Lambda does, so a configuration the SDK refuses fails the build, not the
// released function's first request.

import { spawn } from "node:child_process";
import { tmpdir } from "node:os";

// Long enough for any domain that loads, so only one that hangs reaches it.
const LOAD_TIMEOUT_MS = 10_000;

/** Throws with what the process wrote, when the function's code does not load. */
export function checkFunctionLoads(
  code: string,
  timeoutMs = LOAD_TIMEOUT_MS,
): Promise<void> {
  return new Promise((resolve, reject) => {
    // The code arrives on standard input, as CommonJS, from a directory nothing resolves in. The
    // build's environment is left out, so loading cannot use its credentials or settings. What the
    // function logs is not read.
    const loader = spawn(process.execPath, ["--input-type=commonjs", "-"], {
      cwd: tmpdir(),
      env: {},
      stdio: ["pipe", "ignore", "pipe"],
      timeout: timeoutMs,
    });

    let stderr = "";

    loader.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });

    loader.on("error", reject);
    loader.on("close", (status, signal) => {
      if (status === 0) {
        resolve();
      } else if (signal === null) {
        reject(
          new Error(`The domain's function failed to load:\n${stderr.trim()}`),
        );
      } else {
        reject(
          new Error(
            "The domain's function did not finish loading in the time allowed.",
          ),
        );
      }
    });

    loader.stdin.end(code);
  });
}
