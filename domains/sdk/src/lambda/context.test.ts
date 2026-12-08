import { afterEach, describe, expect, it, vi } from "vitest";

import { appContextFrom } from "./context.ts";
import type { ProxyEvent } from "./event.ts";

const TRACE_ID = "1-5759e988-bd862e3fe1be46a994272793";

const API_REQUEST_ID = "00000000-0000-4000-8000-000000000001";

const NOW = 1_000_000;

// A function that had loaded long before, answering a later request.
const WARM = { loadedAt: 0, firstInvocation: false };

function lambdaContext(remaining: number) {
  return { awsRequestId: "1", getRemainingTimeInMillis: () => remaining };
}

function eventReceivedAt(
  requestTimeEpoch: number,
  requestId?: string,
): ProxyEvent {
  return {
    httpMethod: "GET",
    path: "/v1/todos",
    requestContext: {
      requestTimeEpoch,
      ...(requestId === undefined ? {} : { requestId }),
    },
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
      appContextFrom(
        eventReceivedAt(receivedAt),
        lambdaContext(invocation),
        WARM,
      ),
    ).toMatchObject({ remainingTimeMs: left });
  });

  it.each([[{ httpMethod: "GET", path: "/v1/todos" }], [null]])(
    "gives the invocation's time left for %j, which does not say when it was received",
    (event) => {
      expect(appContextFrom(event, lambdaContext(20_000), WARM)).toMatchObject({
        remainingTimeMs: 20_000,
      });
    },
  );

  it.each([
    ["the first, received before the function had loaded", NOW - 1, true, true],
    ["the first, received once the function had loaded", NOW, true, false],
    [
      "a later one, received before the function had loaded",
      NOW - 1,
      false,
      false,
    ],
  ])(
    "counts a request that is %s as a cold start: %s",
    (_, receivedAt, firstInvocation, coldStart) => {
      expect(
        appContextFrom(eventReceivedAt(receivedAt), lambdaContext(1), {
          loadedAt: NOW,
          firstInvocation,
        }),
      ).toMatchObject({ coldStart });
    },
  );

  it.each([
    [true, true],
    [false, false],
  ])(
    "counts a request with no time of receipt as a cold start when it is the first: %s",
    (firstInvocation, coldStart) => {
      expect(
        appContextFrom(null, lambdaContext(1), {
          loadedAt: NOW,
          firstInvocation,
        }),
      ).toMatchObject({ coldStart });
    },
  );

  it("holds the API's and the invocation's IDs, and the root of its X-Ray trace", () => {
    vi.stubEnv(
      "_X_AMZN_TRACE_ID",
      `Root=${TRACE_ID};Parent=53995c3f42cd8ad8;Sampled=1`,
    );

    expect(
      appContextFrom(
        eventReceivedAt(NOW, API_REQUEST_ID),
        lambdaContext(1),
        WARM,
      ),
    ).toMatchObject({
      apiRequestId: API_REQUEST_ID,
      lambdaRequestId: "1",
      xrayTraceId: TRACE_ID,
    });
  });

  it.each([undefined, "not-a-request-id"])(
    "holds no API request ID for %j",
    (requestId) => {
      const context = appContextFrom(
        eventReceivedAt(NOW, requestId),
        lambdaContext(1),
        WARM,
      );

      expect(context.apiRequestId).toBeUndefined();
    },
  );

  it.each([undefined, "", "Parent=53995c3f42cd8ad8", "Root=not-a-trace"])(
    "holds no X-Ray trace for %j",
    (value) => {
      vi.stubEnv("_X_AMZN_TRACE_ID", value);

      const context = appContextFrom(
        eventReceivedAt(NOW),
        lambdaContext(1),
        WARM,
      );

      expect(context.xrayTraceId).toBeUndefined();
    },
  );
});
