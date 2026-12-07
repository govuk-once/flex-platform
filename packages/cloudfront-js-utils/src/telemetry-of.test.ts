import { describe, expect, it } from "vitest";

import { telemetryOf } from "./telemetry-of.ts";

describe("telemetryOf", () => {
  it("holds the event and its details, and nothing else", () => {
    expect(telemetryOf("something_done", { traceId: "trace" })).toStrictEqual({
      event: "something_done",
      details: { traceId: "trace" },
    });
  });
});
