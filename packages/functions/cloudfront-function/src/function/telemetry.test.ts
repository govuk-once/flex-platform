import { afterEach, describe, expect, it, vi } from "vitest";

import { logOutcome } from "./telemetry.ts";

const REQUEST_IDS = {
  traceId: "1-6b49d200-0123456789abcdef01234567",
  frontdoorRequestId: "r-1",
};

afterEach(() => {
  vi.restoreAllMocks();
});

function logged(log: () => void): unknown[] {
  const lines: string[] = [];
  vi.spyOn(console, "log").mockImplementation((line: string) => {
    lines.push(line);
  });
  log();
  return lines.map((line) => JSON.parse(line) as unknown);
}

describe("logOutcome", () => {
  it("writes one line, with both IDs at its top and the event", () => {
    expect(
      logged(() => {
        logOutcome("viewer_request_path_rejected", REQUEST_IDS);
      }),
    ).toEqual([
      {
        level: "INFO",
        message: "telemetry",
        ...REQUEST_IDS,
        telemetry: { event: "viewer_request_path_rejected", details: {} },
      },
    ]);
  });

  it("adds a reason when there is one", () => {
    expect(
      logged(() => {
        logOutcome("viewer_request_token_invalid", REQUEST_IDS, "segments");
      }),
    ).toEqual([
      {
        level: "INFO",
        message: "telemetry",
        ...REQUEST_IDS,
        telemetry: {
          event: "viewer_request_token_invalid",
          details: { reason: "segments" },
        },
      },
    ]);
  });
});
