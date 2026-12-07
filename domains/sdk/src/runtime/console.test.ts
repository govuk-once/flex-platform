import { Console } from "node:console";
import { PassThrough } from "node:stream";
import { inspect } from "node:util";

import { describe, expect, it } from "vitest";

import { captureLogs } from "../../test/fixtures/captured-logs.ts";
import { replaceConsole } from "./console.ts";
import {
  createLogger,
  createRequestLogger,
  REDACTED,
  withRequest,
} from "./logging.ts";

const SECRET = "SYNTHETIC_SECRET";

const ROUTE = "GET /v1/todos";

// A console of its own, so the test runner's is left alone.
function replacedConsole() {
  const { lines, destination } = captureLogs();

  const logger = createLogger("domain-a", { destination });

  // Pino's default level, info, leaves out debug: so does `log.debug`.
  logger.level = "debug";

  const target = new Console({ stdout: new PassThrough() });

  replaceConsole(logger, target);

  return { lines, logger, target };
}

describe("replaceConsole", () => {
  it.each([
    ["log", 30],
    ["info", 30],
    ["dirxml", 30],
    ["debug", 20],
    ["warn", 40],
    ["error", 50],
    ["trace", 50],
  ] as const)(
    "writes console.%s as one line at level %d, formatted as console prints it",
    (method, level) => {
      const { lines, target } = replacedConsole();

      target[method]("todo %s", "1", { done: false });

      expect(lines).toEqual([
        expect.objectContaining({
          level,
          console: method,
          msg: "todo 1 { done: false }",
        }),
      ]);
    },
  );

  it("keeps what was written in the message, never in the line's fields", () => {
    const { lines, target } = replacedConsole();

    target.log({ status: 500, level: 99, msg: "other" });

    expect(lines).toEqual([
      expect.objectContaining({
        level: 30,
        msg: "{ status: 500, level: 99, msg: 'other' }",
      }),
    ]);
    expect(lines[0]).not.toHaveProperty("status");
  });

  it("writes the console.fatal Lambda adds", () => {
    const { lines, target } = replacedConsole();

    const { fatal } = target as Console & { fatal: (text: string) => void };

    fatal("stopped");

    expect(lines).toEqual([
      expect.objectContaining({ level: 60, console: "fatal", msg: "stopped" }),
    ]);
  });

  it("writes the value console.dir is given, and not its options", () => {
    const { lines, target } = replacedConsole();

    target.dir({ done: false }, { colors: true });

    expect(lines).toEqual([
      expect.objectContaining({ console: "dir", msg: "{ done: false }" }),
    ]);
  });

  it("is followed by the methods that print through another", () => {
    const { lines, target } = replacedConsole();

    target.count("todos");
    target.group("group");
    target.table([{ id: "1" }]);
    target.assert(true, "unseen");
    target.assert(false, "todo %s", "1");

    expect(lines).toMatchObject([
      { console: "log", msg: "todos: 1" },
      { console: "log", msg: "group" },
      { console: "log", msg: expect.stringContaining("id") as string },
      { console: "warn", msg: "Assertion failed: todo 1" },
    ]);
  });

  it.each([
    ["an error's message", new Error(`for ${SECRET}`)],
    ["an error's cause", new Error("a", { cause: new Error(SECRET) })],
    ["a Map", new Map([["id", SECRET]])],
    ["an object's key", { [SECRET]: 1 }],
    ["an array", [["id", SECRET]]],
    ["JSON", JSON.stringify({ id: SECRET })],
    [
      "a class's private state, as it prints itself",
      { [inspect.custom]: () => SECRET },
    ],
  ])("redacts a caller's value in %s", (_, value) => {
    const { lines, logger, target } = replacedConsole();

    withRequest(logger, [SECRET], () => {
      target.log("written", value);
    });

    expect(lines).toMatchObject([{ msg: REDACTED }]);
  });

  it("redacts a value longer than console would print in full", () => {
    const { lines, logger, target } = replacedConsole();

    const token = "a".repeat(20_000);

    withRequest(logger, [token], () => {
      target.log({ token });
    });

    expect(lines).toMatchObject([{ msg: REDACTED }]);
  });

  it("does not throw for a value that throws as it is printed", () => {
    const { lines, target } = replacedConsole();

    target.log({
      [inspect.custom]: () => {
        throw new Error(SECRET);
      },
    });

    expect(lines).toMatchObject([
      { msg: "console: output could not be formatted" },
    ]);
  });

  it("writes through the running handler's log, with the request's fields and the caller's values redacted", () => {
    const { lines, logger, target } = replacedConsole();

    const log = createRequestLogger(logger, { route: ROUTE });

    withRequest(log, [SECRET], () => {
      target.log("caller", SECRET);
    });

    target.log("after");

    expect(lines).toEqual([
      expect.objectContaining({ route: ROUTE, msg: REDACTED }),
      expect.objectContaining({ msg: "after" }),
    ]);
    expect(lines[1]).not.toHaveProperty("route");
    expect(JSON.stringify(lines)).not.toContain(SECRET);
  });
});
