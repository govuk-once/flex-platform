import { afterEach, assert, describe, expect, it, vi } from "vitest";

import type { LogSink } from "./logging.ts";
import { runFetch } from "./schedule-fetch.ts";

const SILENT: LogSink = { info: () => undefined, warn: () => undefined };

function captureLog() {
  const lines: { level: string; fields: object; message: string }[] = [];
  const log: LogSink = {
    info: (fields, message) => lines.push({ level: "info", fields, message }),
    warn: (fields, message) => lines.push({ level: "warn", fields, message }),
  };
  return { log, lines };
}

// Answers locally, recording the signal each request was sent with.
function stubFetch() {
  return vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(() => Promise.resolve(new Response("{}")));
}

function sentSignal(spy: ReturnType<typeof stubFetch>): AbortSignal {
  const signal = spy.mock.calls[0]?.[1]?.signal;
  assert.instanceOf(signal, AbortSignal);
  return signal;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("runFetch", () => {
  it("sends the request as given, aborted with the run", async () => {
    const spy = stubFetch();
    const run = new AbortController();

    await runFetch(run.signal, SILENT)("https://upstream.test/a", {
      method: "POST",
      body: "{}",
    });

    expect(spy.mock.calls[0]?.[0]).toBe("https://upstream.test/a");
    expect(spy.mock.calls[0]?.[1]).toMatchObject({
      method: "POST",
      body: "{}",
    });
    const signal = sentSignal(spy);
    expect(signal.aborted).toBe(false);
    run.abort();
    expect(signal.aborted).toBe(true);
  });

  it("is aborted by a signal the script passes as well", async () => {
    const spy = stubFetch();
    const own = new AbortController();

    await runFetch(new AbortController().signal, SILENT)(
      "https://upstream.test",
      {
        signal: own.signal,
      },
    );

    own.abort();
    expect(sentSignal(spy).aborted).toBe(true);
  });

  it("is aborted by the signal of a request the script passes", async () => {
    const spy = stubFetch();
    const own = new AbortController();

    await runFetch(
      new AbortController().signal,
      SILENT,
    )(new Request("https://upstream.test", { signal: own.signal }));

    own.abort();

    expect(sentSignal(spy).aborted).toBe(true);
  });

  it("logs each request it answers with how long it took, and never its address, method or status", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(() =>
      Promise.resolve(new Response("{}", { status: 418 })),
    );

    const { log, lines } = captureLog();

    await runFetch(new AbortController().signal, log)(
      "https://synthetic.test/SYNTHETIC_PATH",
      { method: "PATCH" },
    );

    expect(lines).toEqual([
      {
        level: "info",
        fields: {
          telemetry: {
            event: "gateway_schedule_fetched",
            details: { durationMs: expect.any(Number) as unknown },
          },
        },
        message: "fetch: call answered",
      },
    ]);

    const logged = JSON.stringify(lines);

    expect(logged).not.toContain("SYNTHETIC");
    expect(logged).not.toContain("PATCH");
    expect(logged).not.toContain("418");
  });

  it("fails no request for a log that throws", async () => {
    const response = new Response("{}");
    vi.spyOn(globalThis, "fetch").mockImplementation(() =>
      Promise.resolve(response),
    );
    const log: LogSink = {
      info: () => {
        throw new Error("log failed");
      },
      warn: () => undefined,
    };

    await expect(
      runFetch(new AbortController().signal, log)("https://upstream.test"),
    ).resolves.toBe(response);
  });

  it("logs a request that failed by the error's name alone, and passes the error on", async () => {
    const error = new TypeError("SYNTHETIC_ADDRESS");
    vi.spyOn(globalThis, "fetch").mockImplementation(() =>
      Promise.reject(error),
    );

    const { log, lines } = captureLog();

    await expect(
      runFetch(new AbortController().signal, log)("https://synthetic.test"),
    ).rejects.toBe(error);

    expect(lines).toEqual([
      {
        level: "warn",
        fields: {
          telemetry: {
            event: "gateway_schedule_fetched",
            details: {
              durationMs: expect.any(Number) as unknown,
              reason: "TypeError",
            },
          },
        },
        message: "fetch: call failed",
      },
    ]);
    expect(JSON.stringify(lines)).not.toContain("SYNTHETIC");
  });
});
