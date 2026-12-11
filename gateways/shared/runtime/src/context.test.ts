import {
  afterEach,
  assert,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import type { DeadlineProvider } from "./context.ts";
import { createDriverContext } from "./context.ts";
import { GatewayError } from "./errors.ts";
import type { LogSink } from "./logging.ts";
import type { ResolvedPolicy } from "./policy.ts";

const testPolicy: ResolvedPolicy = {
  timeoutMs: 5_000,
  circuitBreaker: { threshold: 5, durationMs: 120_000 },
  rateLimit: { rps: Infinity },
};

const noDeadline: DeadlineProvider = { remainingMs: () => Infinity };

const CALLER = { pairwiseId: "user-me", service: "app", pushId: "push-me" };

interface LoggedLine {
  readonly level: string;
  readonly fields: object;
  readonly message: string;
}

function recordingSink(): { lines: LoggedLine[]; sink: LogSink } {
  const lines: LoggedLine[] = [];
  return {
    lines,
    sink: {
      info: (fields, message) => lines.push({ level: "info", fields, message }),
      warn: (fields, message) => lines.push({ level: "warn", fields, message }),
    },
  };
}

// A call whose credentials the upstream did not refuse, unless `details` says it did.
const upstreamCalledFields = (details: object) => ({
  telemetry: {
    event: "gateway_upstream_called",
    details: { credentialsRefused: false, ...details },
  },
});

describe("createDriverContext", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("logs a driver's line with its scalar fields under a key of their own", () => {
    const lines: { level: string; fields: object; message: string }[] = [];
    const ctx = createDriverContext(testPolicy, noDeadline, CALLER, new Map(), {
      info: (fields, message) => lines.push({ level: "info", fields, message }),
      warn: (fields, message) => lines.push({ level: "warn", fields, message }),
    });

    ctx.log.info("replayed", { status: 401, operation: "not-this-one" });
    // A JavaScript driver's nested value is dropped, as a payload's would be.
    ctx.log.warn("odd", {
      nested: { token: "SYNTHETIC" },
    } as unknown as Record<string, string>);
    ctx.log.info("bare");

    expect(lines).toEqual([
      {
        level: "info",
        fields: { driver: { status: 401, operation: "not-this-one" } },
        message: "replayed",
      },
      { level: "warn", fields: {}, message: "odd" },
      { level: "info", fields: {}, message: "bare" },
    ]);
  });

  it("holds the caller's claims", () => {
    expect(createDriverContext(testPolicy, noDeadline, CALLER).caller).toEqual(
      CALLER,
    );
  });

  it("upstream invokes the callback with an AbortSignal and returns its result", async () => {
    const ctx = createDriverContext(testPolicy, noDeadline, CALLER);
    const result = await ctx.upstream((signal) => {
      expect(signal).toBeInstanceOf(AbortSignal);
      expect(signal.aborted).toBe(false);
      return Promise.resolve({ id: "123" });
    });
    expect(result).toEqual({ id: "123" });
  });

  it("upstream propagates errors thrown by the callback", async () => {
    const ctx = createDriverContext(testPolicy, noDeadline, CALLER);
    await expect(
      ctx.upstream(() => Promise.reject(new Error("upstream down"))),
    ).rejects.toThrow("upstream down");
  });

  it("supports multiple sequential attempts", async () => {
    const ctx = createDriverContext(testPolicy, noDeadline, CALLER);
    const a = await ctx.upstream(() => Promise.resolve(1));
    const b = await ctx.upstream(() => Promise.resolve(2));
    expect(a).toBe(1);
    expect(b).toBe(2);
  });

  it("times out and throws UPSTREAM_TIMEOUT", async () => {
    const ctx = createDriverContext(testPolicy, noDeadline, CALLER);

    const result = ctx
      .upstream(() => new Promise(() => {}))
      .catch((err: unknown) => err);

    await vi.advanceTimersByTimeAsync(testPolicy.timeoutMs);

    const err = await result;
    assert.instanceOf(err, GatewayError);
    expect(err.code).toBe("UPSTREAM_TIMEOUT");
  });

  it("passes signal that becomes aborted on timeout", async () => {
    const ctx = createDriverContext(testPolicy, noDeadline, CALLER);
    let capturedSignal: AbortSignal | undefined;

    const result = ctx
      .upstream((signal) => {
        capturedSignal = signal;
        return new Promise(() => {});
      })
      .catch(() => {});

    await vi.advanceTimersByTimeAsync(testPolicy.timeoutMs);
    await result;

    expect(capturedSignal?.aborted).toBe(true);
  });

  it("attempts the call even when the deadline is shorter than the policy", async () => {
    // Refusing here would mean the default 10s policy fails every call on any Lambda
    // configured below ~10.5s, without ever contacting the upstream.
    const longPolicy = { ...testPolicy, timeoutMs: 60_000 };
    const shortDeadline: DeadlineProvider = { remainingMs: () => 50 };
    const ctx = createDriverContext(longPolicy, shortDeadline, CALLER);

    const fn = vi.fn(() => Promise.resolve("ran"));
    await expect(ctx.upstream(fn)).resolves.toBe("ran");
    expect(fn).toHaveBeenCalledOnce();
  });

  it("shortens the budget to the remaining deadline", async () => {
    const longPolicy = { ...testPolicy, timeoutMs: 60_000 };
    const ctx = createDriverContext(
      longPolicy,
      { remainingMs: () => 50 },
      CALLER,
    );

    const result = ctx
      .upstream(() => new Promise(() => {}))
      .catch((e: unknown) => e);

    // Well inside the 60s policy timeout, so only the deadline can have aborted this.
    await vi.advanceTimersByTimeAsync(50);

    const err = await result;
    assert.instanceOf(err, GatewayError);
    expect(err.code).toBe("UPSTREAM_TIMEOUT");
  });

  it("refuses to dispatch when the deadline is exhausted", async () => {
    // The abort is a macrotask, so without this guard `fn` is entered unaborted: a fast call
    // succeeds on zero budget, and a real one may dispatch a write before the abort lands.
    const ctx = createDriverContext(
      testPolicy,
      { remainingMs: () => 0 },
      CALLER,
    );

    const fn = vi.fn(() => Promise.resolve("should not run"));
    const err = await ctx.upstream(fn).catch((e: unknown) => e);

    expect(fn).not.toHaveBeenCalled();
    assert.instanceOf(err, GatewayError);
    expect(err.code).toBe("UPSTREAM_TIMEOUT");
    expect(err.message).toContain("exhausted");
  });

  it("uses the policy timeout when it is the tighter of the two", async () => {
    const ctx = createDriverContext(
      testPolicy,
      { remainingMs: () => 60_000 },
      CALLER,
    );

    const result = ctx
      .upstream(() => new Promise(() => {}))
      .catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(testPolicy.timeoutMs);

    const err = await result;
    assert.instanceOf(err, GatewayError);
    expect(err.code).toBe("UPSTREAM_TIMEOUT");
  });

  it("preserves GatewayError thrown by the callback", async () => {
    const ctx = createDriverContext(testPolicy, noDeadline, CALLER);
    const original = new GatewayError(
      "UPSTREAM_REJECTED",
      "rejected by upstream",
    );

    try {
      await ctx.upstream(() => Promise.reject(original));
      expect.fail("should have thrown");
    } catch (err) {
      expect(err).toBe(original);
    }
  });

  describe("an upstream call's line", () => {
    it("says what the driver said the answer was, and how long the attempt took", async () => {
      const { lines, sink } = recordingSink();

      const totals = { callCount: 0, durationMs: 0 };

      const ctx = createDriverContext(
        testPolicy,
        noDeadline,
        CALLER,
        new Map(),
        sink,
        totals,
        new Set(["created"]),
      );

      await ctx.upstream((_signal, attempt) => {
        attempt.answeredWith({ outcome: "created" });
        return Promise.resolve();
      });

      await ctx.upstream((_signal, attempt) => {
        attempt.credentialsRefused();
        attempt.replayed();
        attempt.answeredWith({ code: "NOT_FOUND" });
        return Promise.resolve();
      });

      await ctx.upstream(() => Promise.resolve());

      const durationMs = expect.any(Number) as unknown;

      expect(lines).toEqual([
        {
          level: "info",
          fields: upstreamCalledFields({
            durationMs,
            replayed: false,
            outcome: "created",
          }),
          message: "upstream: call answered",
        },
        {
          level: "warn",
          fields: upstreamCalledFields({
            durationMs,
            replayed: true,
            credentialsRefused: true,
            code: "NOT_FOUND",
          }),
          message: "upstream: call answered with an error",
        },
        {
          level: "info",
          fields: upstreamCalledFields({ durationMs, replayed: false }),
          message: "upstream: call answered",
        },
      ]);
      expect(totals.callCount).toBe(3);
    });

    it("leaves out a report that is not one of the operation's outcomes or the gateway's codes", async () => {
      const { lines, sink } = recordingSink();

      const ctx = createDriverContext(
        testPolicy,
        noDeadline,
        CALLER,
        new Map(),
        sink,
        { callCount: 0, durationMs: 0 },
        new Set(["created"]),
      );

      for (const report of [
        { code: "SYNTHETIC" },
        { code: "toString" },
        { outcome: 404 },
        { outcome: "deleted" },
        { outcome: "toString" },
        null,
      ]) {
        await ctx.upstream((_signal, attemptProp) => {
          const attempt: { answeredWith(result: unknown): void } = attemptProp;

          attempt.answeredWith(report);

          return Promise.resolve();
        });
      }

      expect(lines.map(({ fields }) => fields)).toEqual(
        Array.from({ length: 6 }, () =>
          upstreamCalledFields({
            durationMs: expect.any(Number) as unknown,
            replayed: false,
          }),
        ),
      );
    });

    it("logs a timeout as UPSTREAM_TIMEOUT, with the time it waited", async () => {
      const { lines, sink } = recordingSink();

      const totals = { callCount: 0, durationMs: 0 };

      const ctx = createDriverContext(
        testPolicy,
        noDeadline,
        CALLER,
        new Map(),
        sink,
        totals,
      );

      const result = ctx.upstream(() => new Promise(() => {})).catch(() => {});

      await vi.advanceTimersByTimeAsync(testPolicy.timeoutMs);

      await result;

      expect(lines).toEqual([
        {
          level: "warn",
          fields: upstreamCalledFields({
            durationMs: testPolicy.timeoutMs,
            replayed: false,
            code: "UPSTREAM_TIMEOUT",
          }),
          message: "upstream: call failed",
        },
      ]);
      expect(totals).toEqual({
        callCount: 1,
        durationMs: testPolicy.timeoutMs,
      });
    });

    it("logs a failure as the code the error declares, and any other as INTERNAL", async () => {
      const { lines, sink } = recordingSink();

      const ctx = createDriverContext(
        testPolicy,
        noDeadline,
        CALLER,
        new Map(),
        sink,
      );

      for (const error of [
        new GatewayError("UPSTREAM_ERROR", "upstream said 500"),
        new Error("SYNTHETIC"),
      ]) {
        await ctx
          .upstream((_signal, attempt) => {
            attempt.answeredWith({ outcome: "ok" });
            return Promise.reject(error);
          })
          .catch(() => {});
      }

      expect(lines.map(({ fields }) => fields)).toEqual([
        upstreamCalledFields({
          durationMs: expect.any(Number) as unknown,
          replayed: false,
          code: "UPSTREAM_ERROR",
        }),
        upstreamCalledFields({
          durationMs: expect.any(Number) as unknown,
          replayed: false,
          code: "INTERNAL",
        }),
      ]);
      expect(JSON.stringify(lines)).not.toContain("SYNTHETIC");
    });

    it("keeps a replay on the line of a call that then fails", async () => {
      const { lines, sink } = recordingSink();

      const ctx = createDriverContext(
        testPolicy,
        noDeadline,
        CALLER,
        new Map(),
        sink,
      );

      await ctx
        .upstream((_signal, attempt) => {
          attempt.replayed();
          return Promise.reject(
            new GatewayError("UPSTREAM_ERROR", "the replay failed"),
          );
        })
        .catch(() => {});

      expect(lines.map(({ fields }) => fields)).toEqual([
        upstreamCalledFields({
          durationMs: expect.any(Number) as unknown,
          replayed: true,
          code: "UPSTREAM_ERROR",
        }),
      ]);
    });

    it("writes no line, and counts nothing, for a call refused before it is sent", async () => {
      const { lines, sink } = recordingSink();

      const totals = { callCount: 0, durationMs: 0 };

      const ctx = createDriverContext(
        testPolicy,
        { remainingMs: () => 0 },
        CALLER,
        new Map(),
        sink,
        totals,
      );

      await ctx.upstream(() => Promise.resolve()).catch(() => {});

      expect(lines).toEqual([]);
      expect(totals).toEqual({ callCount: 0, durationMs: 0 });
    });

    it("returns the attempt's result whatever becomes of its line", async () => {
      const ctx = createDriverContext(
        testPolicy,
        noDeadline,
        CALLER,
        new Map(),
        {
          info: () => {
            throw new Error("stdout is closed");
          },
          warn: () => {
            throw new Error("stdout is closed");
          },
        },
      );

      await expect(ctx.upstream(() => Promise.resolve("ran"))).resolves.toBe(
        "ran",
      );
    });
  });
});
