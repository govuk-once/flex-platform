// Loads the function as Lambda does, so a configuration the SDK refuses fails the build, not the
// released function's first request.

import { spawn } from "node:child_process";
import { tmpdir } from "node:os";

// Long enough for any domain that loads, so only one that hangs reaches it.
const LOAD_TIMEOUT_MS = 10_000;

// Lambda waits for the module to load, not for the process to have nothing left to do, so a timer
// or socket the module leaves open does not hold the check.
const EXIT_ONCE_LOADED = "\n;process.exit(0);\n";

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
    });

    let stderr = "";

    let timedOut = false;

    // SIGKILL, which a module cannot handle, so one that catches SIGTERM still stops. Unreferenced,
    // so a process that failed to start leaves nothing waiting on it.
    const timer = setTimeout(() => {
      timedOut = true;

      loader.kill("SIGKILL");
    }, timeoutMs).unref();

    loader.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });

    loader.on("error", reject);
    loader.on("close", (status, signal) => {
      clearTimeout(timer);

      if (timedOut) {
        reject(
          new Error(
            "The domain's function did not finish loading in the time allowed.",
          ),
        );
      } else if (status === 0) {
        resolve();
      } else {
        const ending = signal === null ? "" : ` (${signal})`;

        reject(
          new Error(
            `The domain's function failed to load${ending}:\n${stderr.trim()}`,
          ),
        );
      }
    });

    loader.stdin.end(`${code}${EXIT_ONCE_LOADED}`);
  });
}
