import { traceIdFor } from "@repo/cloudfront-js-utils/trace-id-for";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  CONFIG,
  NOW,
  REQUEST_ID,
  viewerRequestEvent,
} from "../../test/helpers.ts";
import { handler } from "./entry.ts";
import type { ViewerRequestConfig } from "./types.ts";

const logCustomData = vi.hoisted(() => vi.fn<(value: string) => void>());
vi.mock("cloudfront", () => ({ default: { logCustomData } }));

function injectViewerRequest(config: ViewerRequestConfig): void {
  vi.stubGlobal("VIEWER_REQUEST_CONFIG", config);
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW * 1000, toFake: ["Date"] });
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("handler", () => {
  it("passes a valid request on, writing its trace ID to the access log", () => {
    injectViewerRequest(CONFIG);

    const event = viewerRequestEvent();
    const traceId = traceIdFor(REQUEST_ID, NOW);

    expect(handler(event)).toBe(event.request);
    expect(event.request.headers["x-correlation-id"]).toEqual({
      value: traceId,
    });
    expect(logCustomData).toHaveBeenCalledExactlyOnceWith(traceId);
  });

  it("checks the token against the config it was built with", () => {
    injectViewerRequest({
      ...CONFIG,
      issuers: [
        {
          issuer: "https://cognito-idp.eu-west-2.amazonaws.com/eu-west-2_other",
          clientIds: ["other-client"],
        },
      ],
    });

    expect(handler(viewerRequestEvent())).toMatchObject({ statusCode: 401 });
  });

  it("reads the clock, refusing a token that has expired", () => {
    injectViewerRequest(CONFIG);

    vi.setSystemTime((NOW + 3600) * 1000);

    expect(handler(viewerRequestEvent())).toMatchObject({ statusCode: 401 });
  });
});
