import { describe, expect, it, vi } from "vitest";

import { cacheLoadTimer, logCacheLoadsTo } from "./cache-timing.ts";

const cacheLoadedFields = (details: object) => ({
  telemetry: { event: "gateway_cache_loaded", details },
});

function recordingSink() {
  return { info: vi.fn(), warn: vi.fn() };
}

describe("cacheLoadTimer", () => {
  it("logs the first load apart from the refreshes, with how long each took", async () => {
    const log = recordingSink();
    const timeLoad = cacheLoadTimer("secret");

    await logCacheLoadsTo(log, async () => {
      await expect(timeLoad(() => Promise.resolve("first"))).resolves.toBe(
        "first",
      );
      await timeLoad(() => Promise.resolve("second"));
    });

    const durationMs = expect.any(Number) as unknown;

    expect(log.info.mock.calls).toEqual([
      [
        cacheLoadedFields({ cache: "secret", refresh: false, durationMs }),
        "The gateway secret was read",
      ],
      [
        cacheLoadedFields({ cache: "secret", refresh: true, durationMs }),
        "The gateway secret was read",
      ],
    ]);
  });

  it("loads outside any logger's scope, logging nothing", async () => {
    const timeLoad = cacheLoadTimer("role_credentials");

    await expect(timeLoad(() => Promise.resolve("loaded"))).resolves.toBe(
      "loaded",
    );
  });

  it("keeps each scope's logger to its own loads, when they overlap", async () => {
    const first = recordingSink();
    const second = recordingSink();
    const timeLoad = cacheLoadTimer("secret");

    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });

    const slow = logCacheLoadsTo(first, () => timeLoad(() => held));

    await logCacheLoadsTo(second, () => timeLoad(() => Promise.resolve()));
    release();
    await slow;

    expect(first.info).toHaveBeenCalledOnce();
    expect(second.info).toHaveBeenCalledOnce();
  });

  it("logs a failed load with AWS's name for the error, never its message, and rethrows it", async () => {
    const log = recordingSink();
    const timeLoad = cacheLoadTimer("role_credentials");
    const denied = Object.assign(new Error("SYNTHETIC message"), {
      name: "AccessDeniedException",
    });

    await expect(
      logCacheLoadsTo(log, () => timeLoad(() => Promise.reject(denied))),
    ).rejects.toBe(denied);

    expect(log.warn.mock.calls).toEqual([
      [
        cacheLoadedFields({
          cache: "role_credentials",
          refresh: false,
          durationMs: expect.any(Number) as unknown,
          reason: "AccessDeniedException",
        }),
        "The role could not be assumed",
      ],
    ]);
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain("SYNTHETIC");
  });

  it("returns what was loaded whatever becomes of the line", async () => {
    const timeLoad = cacheLoadTimer("secret");
    const failing = {
      info: () => {
        throw new Error("stdout is closed");
      },
      warn: () => undefined,
    };

    await expect(
      logCacheLoadsTo(failing, () => timeLoad(() => Promise.resolve("loaded"))),
    ).resolves.toBe("loaded");
  });
});
