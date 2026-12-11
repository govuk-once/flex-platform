import { describe, expect, it } from "vitest";

import { readCallIds } from "./invocation.ts";

const TRACE_ID = "1-6756f1a0-5d3a9c0e7b2f41d8a6c4e913";

const CALL_ID = "0d7e1c5a-3b8f-4e2a-9c61-f5a2d7b40e18";

describe("readCallIds", () => {
  it("reads the trace ID and the call ID the caller sent", () => {
    expect(
      readCallIds({ custom: { traceId: TRACE_ID, callId: CALL_ID } }),
    ).toEqual({ traceId: TRACE_ID, callId: CALL_ID });
  });

  it("keeps each ID that has its form, and drops the other", () => {
    expect(readCallIds({ custom: { traceId: "x", callId: CALL_ID } })).toEqual({
      callId: CALL_ID,
    });
    expect(readCallIds({ custom: { traceId: TRACE_ID, callId: 7 } })).toEqual({
      traceId: TRACE_ID,
    });
  });

  it.each<[string, unknown]>([
    ["no context", undefined],
    ["a context that isn't an object", "custom"],
    ["no custom values", {}],
    ["custom values that aren't an object", { custom: [TRACE_ID] }],
    [
      "IDs of another form",
      {
        custom: {
          traceId: `${TRACE_ID}\nSYNTHETIC`,
          callId: CALL_ID.toUpperCase(),
        },
      },
    ],
    [
      "IDs only an object's prototype holds",
      {
        custom: Object.create({ traceId: TRACE_ID, callId: CALL_ID }) as object,
      },
    ],
  ])("reads nothing from %s", (_, clientContext) => {
    expect(readCallIds(clientContext)).toEqual({});
  });
});
