import { readCallSites } from "./internal/call-sites.ts";

// Deep enough to pass a test runner's own frames on the way to the file that called in.
const DEPTH = 100;

// The current limit is set back as it was, absent included, so nothing else sees it change.
function withStackTraceLimit<T>(limit: number, run: () => T): T {
  const descriptor = Object.getOwnPropertyDescriptor(Error, "stackTraceLimit");
  Error.stackTraceLimit = limit;
  try {
    return run();
  } finally {
    if (descriptor === undefined) {
      Reflect.deleteProperty(Error, "stackTraceLimit");
    } else {
      Object.defineProperty(Error, "stackTraceLimit", descriptor);
    }
  }
}

/**
 * The files of the functions on the call stack that reached the caller, nearest first, callers
 * that awaited it included, as V8 names them: a path, or a `file:` URL. Read from V8's structured
 * frames, never from stack text, and empty when they can't be read. A frame with no file, or an
 * eval's, is left out.
 */
export function callerFiles(): string[] {
  const target = withStackTraceLimit(DEPTH, () => new Error("call sites"));

  return (
    readCallSites(target, (callSites) =>
      callSites.flatMap((site) => {
        const file: unknown = site.isEval() ? undefined : site.getFileName();
        return typeof file === "string" && file !== "" ? [file] : [];
      }),
    ) ?? []
  );
}
