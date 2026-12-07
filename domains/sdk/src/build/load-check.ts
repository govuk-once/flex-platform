// Loads the function as Lambda does, so a configuration the SDK refuses fails the build, not the
// released function's first request.

import { runInOwnProcess } from "./own-process.ts";

/** Throws with what the process wrote, when the function's code does not load. */
export async function checkFunctionLoads(
  code: string,
  timeoutMs?: number,
): Promise<void> {
  // What the function logs is not read, and it writes nothing else.
  await runInOwnProcess(
    code,
    {
      timedOut:
        "The domain's function did not finish loading in the time allowed.",
      failed: "The domain's function failed to load",
    },
    timeoutMs,
  );
}
