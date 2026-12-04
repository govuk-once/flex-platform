import { afterEach, assert, describe, expect, it, vi } from "vitest";

import { runFetch } from "./schedule-fetch.ts";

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

    await runFetch(run.signal)("https://upstream.test/a", {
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

    await runFetch(new AbortController().signal)("https://upstream.test", {
      signal: own.signal,
    });

    own.abort();
    expect(sentSignal(spy).aborted).toBe(true);
  });

  it("is aborted by the signal of a request the script passes", async () => {
    const spy = stubFetch();
    const own = new AbortController();

    await runFetch(new AbortController().signal)(
      new Request("https://upstream.test", { signal: own.signal }),
    );

    own.abort();
    expect(sentSignal(spy).aborted).toBe(true);
  });
});
