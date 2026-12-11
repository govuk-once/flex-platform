import { spawnSync } from "node:child_process";
import { inspect } from "node:util";

import pino from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";

import { captureLogs } from "../../test/fixtures/captured-logs.ts";
import type { RequestIds } from "./logging.ts";
import {
  createLogger,
  createRequestLogger,
  REDACTED,
  requestFields,
  withRequest,
} from "./logging.ts";

const TRACE_ID = "1-5759e988-bd862e3fe1be46a994272793";

const IDS: RequestIds = {
  traceId: TRACE_ID,
  frontdoorRequestId: "Gx3kq8VbN2mZpQ7rT1sYwA==",
  apiRequestId: "00000000-0000-4000-8000-000000000001",
  lambdaRequestId: "c6af9ac6-7b61-11e6-9a41-93e812345678",
  xrayTraceId: "1-6759e988-bd862e3fe1be46a994272794",
};

const ROUTE = "GET /v1/todos";

function capturedLogger(functionVersion?: string) {
  const { lines, destination } = captureLogs();

  return {
    lines,
    logger: createLogger("domain-a", { destination, functionVersion }),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("createLogger", () => {
  it("writes to standard output synchronously, unless given a destination", () => {
    const open = vi.spyOn(pino, "destination");

    capturedLogger();

    expect(open).not.toHaveBeenCalled();

    createLogger("domain-a");

    expect(open).toHaveBeenCalledExactlyOnceWith({ dest: 1, sync: true });
  });

  it("writes one JSON line in the gateways' format, under the domain's name", () => {
    const { lines, logger } = capturedLogger();

    logger.warn({ route: "POST /v1/todos", status: 400 }, "request refused");

    const [{ time, hostname, ...line } = {}] = lines;

    expect(typeof time).toBe("number");
    expect(typeof hostname).toBe("string");
    expect(line).toEqual({
      level: 40,
      pid: process.pid,
      name: "domain-a",
      domain: "domain-a",
      route: "POST /v1/todos",
      status: 400,
      msg: "request refused",
    });
  });

  it("writes the environment and the function's and SDK's versions on every line, a request's included, when it has them", () => {
    const { lines, destination } = captureLogs();

    const fields = {
      environment: "development",
      functionVersion: "14",
      sdkVersion: "1.2.3",
    };

    const logger = createLogger("domain-a", { destination, ...fields });

    const unversioned = capturedLogger();

    logger.info("loaded");

    createRequestLogger(logger, { route: ROUTE }).info("handler line");

    unversioned.logger.info("unversioned");

    expect(lines).toEqual([
      expect.objectContaining({ ...fields, msg: "loaded" }),
      expect.objectContaining({ ...fields, msg: "handler line" }),
    ]);

    for (const field of Object.keys(fields)) {
      expect(unversioned.lines[0]).not.toHaveProperty(field);
    }
  });
});

// In a process of its own, which is killed as soon as the lines are written. One that ends by
// itself writes whatever is waiting, so it would not show a line that was left to be written later.
describe("createLogger without a destination", () => {
  const LOGGING = JSON.stringify(import.meta.resolve("./logging.ts"));

  const SCRIPT = `
    import { createLogger, withRequest } from ${LOGGING};

    const logger = createLogger("domain-a");

    withRequest(logger, ["user-a"], () => {
      for (let line = 1; line <= 4; line++) logger.info({ line, who: "user-a" }, "written");
    });

    process.kill(process.pid, "SIGKILL");
  `;

  it("has written every line, redacted, by the time each call returns", () => {
    const { signal, stdout, stderr } = spawnSync(
      process.execPath,
      ["--input-type=module", "--eval", SCRIPT],
      { encoding: "utf-8" },
    );

    const lines = stdout
      .split("\n")
      .filter((line) => line !== "")
      .map((line): unknown => JSON.parse(line));

    expect(stderr).toBe("");
    expect(signal).toBe("SIGKILL");
    expect(lines).toMatchObject(
      [1, 2, 3, 4].map((line) => ({ line, who: REDACTED, msg: "written" })),
    );
  });
});

describe("requestFields", () => {
  it("holds the IDs the request has", () => {
    expect(requestFields(IDS)).toEqual(IDS);
    expect(requestFields({ ...IDS, traceId: undefined })).not.toHaveProperty(
      "traceId",
    );
    expect(requestFields({})).toEqual({});
  });
});

describe("createRequestLogger", () => {
  it("writes what it is given, with the request's fields", () => {
    const { lines, logger } = capturedLogger();

    const log = createRequestLogger(logger, { ...IDS, route: ROUTE });

    log.info("todo not found");
    log.error({ todo: { id: "1" }, pairwiseId: "user-a" }, "todo invalid");

    expect(lines).toMatchObject([
      { level: 30, msg: "todo not found", traceId: TRACE_ID, route: ROUTE },
      {
        level: 50,
        msg: "todo invalid",
        traceId: TRACE_ID,
        route: ROUTE,
        todo: { id: "1" },
        pairwiseId: "user-a",
      },
    ]);
  });

  it("drops the request's fields a handler writes, in a line or its bindings", () => {
    const { lines, logger } = capturedLogger("14");

    const log = createRequestLogger(logger, { route: ROUTE });

    const written = {
      environment: "other",
      sdkVersion: "other",
      traceId: "other",
      frontdoorRequestId: "other",
      apiRequestId: "other",
      lambdaRequestId: "other",
      xrayTraceId: "other",
      callId: "other",
      telemetry: { event: "domain_request_answered", details: {} },
    };

    const replaced = { domain: "other", functionVersion: "1" };

    log.info(
      { ...written, ...replaced, route: "other", attempt: 2 },
      "retrying",
    );
    log.setBindings({ ...written, ...replaced, region: "a" });
    log.info("bound");

    expect(lines).toEqual([
      expect.objectContaining({
        domain: "domain-a",
        functionVersion: "14",
        route: ROUTE,
        attempt: 2,
        msg: "retrying",
      }),
      expect.objectContaining({
        domain: "domain-a",
        functionVersion: "14",
        route: ROUTE,
        region: "a",
        msg: "bound",
      }),
    ]);

    for (const line of lines) {
      for (const field of Object.keys(written)) {
        expect(line).not.toHaveProperty(field);
      }
    }
  });

  it("writes the request's fields after a child's own", () => {
    const written: string[] = [];

    const logger = createLogger("domain-a", {
      destination: { write: (line: string) => written.push(line) },
    });

    createRequestLogger(logger, { ...IDS, route: ROUTE })
      .child({ route: "other" })
      .info("from a child");

    const [line = ""] = written;

    expect(line.lastIndexOf(`"route":"${ROUTE}"`)).toBeGreaterThan(
      line.indexOf('"route":"other"'),
    );
    expect(JSON.parse(line)).toMatchObject({ traceId: TRACE_ID, route: ROUTE });
  });
});

describe("withRequest", () => {
  const HELD = ["token.value.sig", "user-a", 'push"a'];

  it("replaces any text holding a value, in a line's message, fields, keys and bindings", async () => {
    const { lines, logger } = capturedLogger();

    const log = createRequestLogger(logger, { ...IDS, route: ROUTE });

    await withRequest(log, HELD, async () => {
      log.info({ note: "for user-a", ids: ["1", 'push"a'] }, "seen");
      log.warn("token %s", "Bearer token.value.sig");
      log.child({ who: "user-a" }).info({ "user-a": 1 }, "bound");

      await Promise.resolve();

      log.info({ later: "user-a" }, "after an await");
    });

    expect(lines).toMatchObject([
      { msg: "seen", note: REDACTED, ids: ["1", REDACTED], route: ROUTE },
      { msg: REDACTED },
      { msg: "bound", who: REDACTED, [REDACTED]: 1 },
      { msg: "after an await", later: REDACTED },
    ]);
    expect(JSON.stringify(lines)).not.toMatch(/user-a|token\.value|push/);
  });

  it("redacts a line that is not JSON, as a handler's own serializer can make one", () => {
    const written: string[] = [];

    const logger = createLogger("domain-a", {
      destination: { write: (line: string) => written.push(line) },
    });

    // Pino writes `"msg":undefined` for a message serialized to nothing.
    const log = logger.child({}, { serializers: { msg: () => undefined } });

    withRequest(log, HELD, () => {
      log.info({ note: "for user-a", id: 'push"a' }, "seen");
    });

    const [line = ""] = written;

    expect(() => {
      JSON.parse(line);
    }).toThrow(SyntaxError);
    expect(line).toContain(`"note":"for ${REDACTED}"`);
    expect(line).toContain(`"id":"${REDACTED}"`);
    expect(line).not.toMatch(/user-a|push/);
  });

  it.each([
    ["a value JSON escaped", JSON.stringify({ id: 'push"a' })],
    ["a value console escaped", inspect({ id: "push'\"`a" })],
    ["a value another is part of", "for user-a-longer"],
  ])("redacts %s, in a line that is not JSON", (_, note) => {
    const written: string[] = [];

    const logger = createLogger("domain-a", {
      destination: { write: (line: string) => written.push(line) },
    });

    const log = logger.child({}, { serializers: { msg: () => undefined } });

    withRequest(log, ["user-a", "user-a-longer", 'push"a', "push'\"`a"], () => {
      log.info({ note }, "seen");
    });

    expect(written).toEqual([expect.stringContaining(REDACTED)]);
    expect(written.join("\n")).not.toMatch(/user-a|longer|push/);
  });

  it("leaves a line alone where no value appears", () => {
    const { lines, logger } = capturedLogger();

    withRequest(logger, HELD, () => {
      logger.info({ count: 1 }, "nothing held");
    });

    expect(lines).toMatchObject([{ msg: "nothing held", count: 1 }]);
  });

  it("redacts only the values of the request it runs in, and none outside one", () => {
    const { lines, logger } = capturedLogger();

    withRequest(logger, ["user-a"], () => {
      withRequest(logger, ["user-b"], () => {
        logger.info("for user-a");
        logger.info("for user-b");
      });

      logger.info("for user-a");
    });

    logger.info("for user-a");

    expect(lines).toMatchObject([
      { msg: "for user-a" },
      { msg: REDACTED },
      { msg: REDACTED },
      { msg: "for user-a" },
    ]);
  });

  it.each([
    ["JSON", JSON.stringify({ id: 'push"a' })],
    ["console", inspect({ id: "push'\"`a" })],
  ])("redacts a value %s escaped inside the message", (_, text) => {
    const { lines, logger } = capturedLogger();

    withRequest(logger, ['push"a', "push'\"`a"], () => {
      logger.info(text);
    });

    expect(lines).toMatchObject([{ msg: REDACTED }]);
  });
});
