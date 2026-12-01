import { afterEach, describe, expect, it, vi } from "vitest";

import { appContextFrom } from "./context.ts";
import type { ProxyEvent } from "./event.ts";

const TRACE_ID = "1-5759e988-bd862e3fe1be46a994272793";

const NOW = 1_000_000;

function lambdaContext(remaining: number) {
  return { awsRequestId: "1", getRemainingTimeInMillis: () => remaining };
}

function eventReceivedAt(requestTimeEpoch: number): ProxyEvent {
  return {
    httpMethod: "GET",
    path: "/v1/todos",
    requestContext: { requestTimeEpoch },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("appContextFrom", () => {
  it.each([
    [
      "the invocation's, while the API waits longer",
      20_000,
      NOW - 1_000,
      20_000,
    ],
    ["the API's, after a cold start", 29_000, NOW - 3_000, 26_000],
    [
      "already over, once the API has stopped waiting",
      29_000,
      NOW - 30_000,
      -1_000,
    ],
  ])("gives a time left that is %s", (_, invocation, receivedAt, left) => {
    vi.useFakeTimers({ now: NOW });

    expect(
      appContextFrom(eventReceivedAt(receivedAt), lambdaContext(invocation)),
    ).toMatchObject({ remainingTimeMs: left });
  });

  it.each([[{ httpMethod: "GET", path: "/v1/todos" }], [null]])(
    "gives the invocation's time left for %j, which does not say when it was received",
    (event) => {
      expect(appContextFrom(event, lambdaContext(20_000))).toMatchObject({
        remainingTimeMs: 20_000,
      });
    },
  );

  it("holds the invocation's ID, and the root of its X-Ray trace", () => {
    vi.stubEnv(
      "_X_AMZN_TRACE_ID",
      `Root=${TRACE_ID};Parent=53995c3f42cd8ad8;Sampled=1`,
    );

    expect(
      appContextFrom(eventReceivedAt(NOW), lambdaContext(1)),
    ).toMatchObject({ lambdaRequestId: "1", xrayTraceId: TRACE_ID });
  });

  it.each([undefined, "", "Parent=53995c3f42cd8ad8", "Root=not-a-trace"])(
    "holds no X-Ray trace for %j",
    (value) => {
      vi.stubEnv("_X_AMZN_TRACE_ID", value);

      const context = appContextFrom(eventReceivedAt(NOW), lambdaContext(1));

      expect(context.xrayTraceId).toBeUndefined();
    },
  );
});
