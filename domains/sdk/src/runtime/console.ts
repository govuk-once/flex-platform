// In a deployed function, what is written to `console` goes through the SDK's logger, as one
// line formatted as `console` would print it. So the output of a domain's code and of the libraries
// it uses is redacted, and holds the request's fields while one is answered, as its `log` does.
// Lambda would otherwise write it as plain text, unredacted, between the JSON lines.
//
// What was written stays in `msg`, never in the line's fields, so a library's
// `console.log({ status: 500 })` cannot pass for a field a filter or an alarm reads. `console`
// names the method it came through.
//
// What never calls `console` is not covered: a write to `process.stdout` or `process.stderr`, or a
// method taken from `console` before the function was created.

import { formatWithOptions } from "node:util";

import type { Level, Logger } from "pino";

import { currentLogger } from "./logging.ts";

// The methods that print for themselves. The others, such as `table`, `assert` and `count`, print
// through one of these. `trace` and `fatal` are here as Lambda replaces them with its own.
const METHOD_LEVELS = {
  debug: "debug",
  dir: "info",
  dirxml: "info",
  error: "error",
  fatal: "fatal",
  info: "info",
  log: "info",
  trace: "error",
  warn: "warn",
} as const satisfies Record<string, Level>;

// Long text is never cut short, since part of a caller's value would not be recognised as it.
function textOf(data: readonly unknown[]): string {
  try {
    return formatWithOptions(
      { colors: false, maxStringLength: Infinity },
      ...data,
    );
  } catch {
    // An object can throw as it is printed. Logging it must not fail the request.
    return "console: output could not be formatted";
  }
}

/** Writes what `target`'s output methods are given through `logger`, or the request's own log. */
export function replaceConsole(
  logger: Logger,
  target: Console = console,
): void {
  for (const [method, level] of Object.entries(METHOD_LEVELS)) {
    Object.assign(target, {
      [method]: (...data: unknown[]) => {
        // What follows a value given to `dir` is how to print it.
        const printed = method === "dir" ? data.slice(0, 1) : data;

        currentLogger(logger)[level]({ console: method }, textOf(printed));
      },
    });
  }
}
