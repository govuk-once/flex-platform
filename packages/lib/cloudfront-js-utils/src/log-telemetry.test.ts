import { afterEach, describe, expect, it, vi } from "vitest";

import { logTelemetry } from "./log-telemetry.ts";

describe("logTelemetry", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("writes one JSON line with the level, the event and its details", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);

    logTelemetry("ERROR", "something_failed", { reason: "unknown" }, {});

    expect(log).toHaveBeenCalledExactlyOnceWith(
      JSON.stringify({
        level: "ERROR",
        message: "telemetry",
        telemetry: {
          event: "something_failed",
          details: { reason: "unknown" },
        },
      }),
    );
  });

  it("writes the fields at the top of the line, leaving out any that are undefined", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);

    logTelemetry(
      "INFO",
      "something_done",
      { durationMs: 3 },
      { traceId: "trace", lambdaRequestId: "request", domain: undefined },
    );

    expect(log).toHaveBeenCalledExactlyOnceWith(
      JSON.stringify({
        level: "INFO",
        message: "telemetry",
        traceId: "trace",
        lambdaRequestId: "request",
        telemetry: { event: "something_done", details: { durationMs: 3 } },
      }),
    );
  });
});
