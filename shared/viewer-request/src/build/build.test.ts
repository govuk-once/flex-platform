import type {
  CloudFrontResponse,
  ViewerRequestEvent,
} from "@repo/cloudfront-function";
import { loadViewerRequestFunction } from "@repo/cloudfront-function/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  AUDIENCE,
  CONFIG,
  pipelineHeaders,
  token,
  viewerRequestEvent,
} from "../../test/helpers.ts";
import { buildViewerRequestFunction } from "./build.ts";

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

// Tokens for the built function, which reads the real clock.
function liveToken(payload: Record<string, unknown> = {}): string {
  return token({}, { exp: Math.floor(Date.now() / 1000) + 300, ...payload });
}

function eventWith(liveTokenValue: string): ViewerRequestEvent {
  return viewerRequestEvent({
    headers: pipelineHeaders({ "x-flex-ci-token": liveTokenValue }),
  });
}

describe("buildViewerRequestFunction", () => {
  it("produces a bundle within CloudFront's size limit and in the runtime's shape", () => {
    const code = buildViewerRequestFunction(CONFIG);

    // CloudFront refuses a function larger than 10 KB.
    expect(Buffer.byteLength(code)).toBeLessThanOrEqual(10 * 1024);
    expect(code).toContain("function handler(");
    expect(code).not.toMatch(/\bexport\b/);
  });

  it("runs, passing a pipeline's request on under an ID that it writes to the access log", async () => {
    const { handler, accessLog } = await loadViewerRequestFunction(
      buildViewerRequestFunction(CONFIG),
    );
    const event = eventWith(liveToken());

    expect(handler(event)).toBe(event.request);
    expect(event.request.headers["x-correlation-id"]?.value).toMatch(
      /^1-[0-9a-f]{8}-[0-9a-f]{24}$/,
    );
    expect(accessLog).toEqual([
      event.request.headers["x-correlation-id"]?.value,
    ]);
  });

  it("refuses a token that has expired by the real clock", async () => {
    const { handler } = await loadViewerRequestFunction(
      buildViewerRequestFunction(CONFIG),
    );
    const result = handler(
      eventWith(liveToken({ exp: Math.floor(Date.now() / 1000) - 1 })),
    ) as CloudFrontResponse;

    expect(result.statusCode).toBe(401);
  });

  it("bakes in the issuer and the audience it was built with", async () => {
    const { handler: other } = await loadViewerRequestFunction(
      buildViewerRequestFunction({
        issuer: "https://issuer.example",
        audience: "https://other.flex-shared.example/ci",
      }),
    );
    const ours = eventWith(liveToken());
    const theirs = eventWith(
      liveToken({
        iss: "https://issuer.example",
        aud: "https://other.flex-shared.example/ci",
      }),
    );

    expect((other(ours) as CloudFrontResponse).statusCode).toBe(401);
    expect(other(theirs)).toBe(theirs.request);

    const { handler: built } = await loadViewerRequestFunction(
      buildViewerRequestFunction(CONFIG),
    );
    expect(
      (
        built(
          eventWith(liveToken({ aud: `${AUDIENCE}/other` })),
        ) as CloudFrontResponse
      ).statusCode,
    ).toBe(401);
  });
});
