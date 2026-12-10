import type { TimeLeft } from "./release.ts";

/**
 * Reads until `read` answers a value, and answers it. Between reads it sleeps for as long as
 * `delayMs` says for that pass, counted from 0. It answers `undefined` once less than the next
 * sleep is left of `timeLeft`, which it reads each time: so the time the reads themselves take is
 * counted, and a wait never outlasts the attempt it is part of. It always reads once.
 */
export async function polled<Value>(
  read: () => Promise<Value | undefined>,
  delayMs: (pass: number) => number,
  timeLeft: TimeLeft,
): Promise<Value | undefined> {
  for (let pass = 0; ; pass += 1) {
    const value = await read();
    if (value !== undefined) return value;
    const delay = delayMs(pass);
    if (delay > timeLeft()) return undefined;
    // In the loop, since each read waits for the one before it.
    await new Promise((resolve) => setTimeout(resolve, delay)); // NOSONAR
  }
}
