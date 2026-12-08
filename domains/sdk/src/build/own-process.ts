// Runs code the build bundled in a Node process of its own, so a domain's module never runs in the
// command's process, with its environment.

import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { Readable } from "node:stream";

import type { Env } from "@repo/utils/required-env";

// Long enough for any domain that loads, so only one that hangs reaches it.
const TIMEOUT_MS = 10_000;

/**
 * The file descriptor the code writes what it made to. Standard output is not read, since a
 * domain's module may print as it loads.
 */
export const OUTPUT_FD = 3;

// Lambda waits for the module to load, not for the process to have nothing left to do, so a timer
// or socket the module leaves open does not hold the run.
const EXIT_ONCE_LOADED = "\n;process.exit(0);\n";

export interface RunFailures {
  /** The whole error, for code still running when the time allowed has passed. */
  readonly timedOut: string;
  /** What starts the error for code that fails, before what the process wrote. */
  readonly failed: string;
}

/**
 * Runs CommonJS until it has loaded, and returns what it wrote to `OUTPUT_FD`. Throws with what
 * the process wrote to standard error, when the code fails. The code sees only the variables in
 * `env`.
 */
export function runInOwnProcess(
  code: string,
  failures: RunFailures,
  timeoutMs = TIMEOUT_MS,
  env: Env = {},
): Promise<string> {
  return new Promise((resolve, reject) => {
    // The code arrives on standard input, as CommonJS, from a directory nothing resolves in. The
    // build's environment is left out, so the code cannot use its credentials or settings.
    const runner = spawn(process.execPath, ["--input-type=commonjs", "-"], {
      cwd: tmpdir(),
      env,
      stdio: ["pipe", "ignore", "pipe", "pipe"],
    });

    let stderr = "";

    let written = "";

    let timedOut = false;

    // SIGKILL, which a module cannot handle, so one that catches SIGTERM still stops. Unreferenced,
    // so a process that failed to start leaves nothing waiting on it.
    const timer = setTimeout(() => {
      timedOut = true;

      runner.kill("SIGKILL");
    }, timeoutMs).unref();

    // With a fourth stream, the types no longer say which of them are there.
    runner.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });

    const output = runner.stdio[OUTPUT_FD];

    if (output instanceof Readable) {
      output.setEncoding("utf8").on("data", (chunk: string) => {
        written += chunk;
      });
    }

    runner.on("error", reject);
    // Once the process has ended and each of its streams has closed, so nothing it wrote is
    // still to come.
    runner.on("close", (status, signal) => {
      clearTimeout(timer);

      if (timedOut) {
        reject(new Error(failures.timedOut));
      } else if (status === 0) {
        resolve(written);
      } else {
        const ending = signal === null ? "" : ` (${signal})`;

        reject(new Error(`${failures.failed}${ending}:\n${stderr.trim()}`));
      }
    });

    runner.stdin?.end(`${code}${EXIT_ONCE_LOADED}`);
  });
}
