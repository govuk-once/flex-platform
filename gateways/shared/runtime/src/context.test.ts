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
import type { ResolvedPolicy } from "./policy.ts";

const testPolicy: ResolvedPolicy = {
  timeoutMs: 5_000,
  circuitBreaker: { threshold: 5, durationMs: 120_000 },
  rateLimit: { rps: Infinity },
};

const noDeadline: DeadlineProvider = { remainingMs: () => Infinity };

const CALLER = { pairwiseId: "user-me", service: "app", pushId: "push-me" };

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
});
