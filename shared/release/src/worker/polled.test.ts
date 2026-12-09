import { afterEach, describe, expect, it, vi } from "vitest";

import { polled } from "./polled.ts";

// Answers nothing until the read numbered `from`, counted from 1, and counts the reads.
function reader(from: number) {
  const state = { reads: 0 };
  const read = () => {
    state.reads += 1;
    return Promise.resolve(state.reads < from ? undefined : state.reads);
  };
  return { read, state };
}

describe("polled", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("answers the first value read, without sleeping or reading the clock", async () => {
    const { read, state } = reader(1);
    const timeLeft = vi.fn(() => 0);

    await expect(polled(read, () => 5000, timeLeft)).resolves.toBe(1);
    expect(state.reads).toBe(1);
    expect(timeLeft).not.toHaveBeenCalled();
  });

  it("sleeps between reads for as long as each pass is given", async () => {
    vi.useFakeTimers();
    const { read, state } = reader(4);
    const passes: number[] = [];

    const value = polled(
      read,
      (pass) => {
        passes.push(pass);
        return 1000 * 2 ** pass;
      },
      () => 60_000,
    );
    // After 1, then 2, then 4 seconds.
    await vi.advanceTimersByTimeAsync(6999);
    expect(state.reads).toBe(3);
    await vi.advanceTimersByTimeAsync(1);

    await expect(value).resolves.toBe(4);
    expect(passes).toEqual([0, 1, 2]);
  });

  // Slow reads take time the sleeps don't account for, so the clock is read on every pass.
  it("answers nothing once less than the next sleep is left, by the clock each time", async () => {
    vi.useFakeTimers();
    const { read, state } = reader(Infinity);
    const left = [17_000, 9_000, 1_000];
    let asked = 0;

    const value = polled(
      read,
      () => 5000,
      () => left[asked++] ?? 0,
    );
    await vi.advanceTimersByTimeAsync(10_000);

    await expect(value).resolves.toBeUndefined();
    expect(state.reads).toBe(3);
    expect(asked).toBe(3);
  });

  it("reads once when there is no time to wait", async () => {
    const { read, state } = reader(Infinity);

    await expect(
      polled(
        read,
        () => 5000,
        () => 0,
      ),
    ).resolves.toBeUndefined();
    expect(state.reads).toBe(1);
  });

  it("passes on a read that fails", async () => {
    await expect(
      polled(
        () => Promise.reject(new TypeError("SYNTHETIC")),
        () => 5000,
        () => 60_000,
      ),
    ).rejects.toThrow(TypeError);
  });
});
