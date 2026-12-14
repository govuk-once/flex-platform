import { afterEach, describe, expect, it, vi } from "vitest";

import { startTimer } from "./start-timer.ts";

describe("startTimer", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("reads the milliseconds since it started, each time it is read", () => {
    vi.useFakeTimers();

    const elapsedMs = startTimer();

    vi.advanceTimersByTime(40);
    expect(elapsedMs()).toBe(40);

    vi.advanceTimersByTime(2);
    expect(elapsedMs()).toBe(42);
  });

  it("reads whole milliseconds, to the nearest", () => {
    vi.useFakeTimers();

    const elapsedMs = startTimer();

    vi.advanceTimersByTime(0.4);
    expect(elapsedMs()).toBe(0);

    vi.advanceTimersByTime(0.2);
    expect(elapsedMs()).toBe(1);
  });
});
