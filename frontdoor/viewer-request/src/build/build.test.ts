import type { CloudFrontResponse } from "@repo/cloudfront-function";
import { loadViewerRequestFunction } from "@repo/cloudfront-function/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  CONFIG,
  ISSUER,
  token,
  viewerRequestEvent,
} from "../../test/helpers.ts";
import type { ViewerRequestConfig } from "../function/types.ts";
import { buildViewerRequestFunction } from "./build.ts";

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

// Tokens for the built function, which reads the real clock.
function liveToken(payload: Record<string, unknown> = {}): string {
  return token({}, { exp: Math.floor(Date.now() / 1000) + 3600, ...payload });
}

describe("buildViewerRequestFunction", () => {
  it("produces a bundle within CloudFront's size limit and in the runtime's shape", () => {
    const code = buildViewerRequestFunction(CONFIG);

    // CloudFront refuses a function larger than 10 KB.
    expect(Buffer.byteLength(code)).toBeLessThanOrEqual(10 * 1024);
    expect(code).toContain("function handler(");
    expect(code).not.toMatch(/\bexport\b/);
  });

  it("runs, passing a valid request on under an ID that it writes to the access log", async () => {
    const { handler, accessLog } = await loadViewerRequestFunction(
      buildViewerRequestFunction(CONFIG),
    );
    const event = viewerRequestEvent({
      headers: { authorization: `Bearer ${liveToken()}` },
    });

    expect(handler(event)).toBe(event.request);
    expect(event.request.headers["x-correlation-id"]?.value).toMatch(
      /^1-[0-9a-f]{8}-[0-9a-f]{24}$/,
    );
    expect(accessLog).toEqual([
      event.request.headers["x-correlation-id"]?.value,
    ]);
  });

  it("keeps a sealed value, and refuses one that isn't five parts", async () => {
    const { handler } = await loadViewerRequestFunction(
      buildViewerRequestFunction(CONFIG),
    );
    const event = (sealed: string) =>
      viewerRequestEvent({
        headers: {
          authorization: `Bearer ${liveToken()}`,
          "x-flex-sealed": sealed,
          "x-flex-unsealed": "forged",
        },
      });

    const passed = event("aGVhZGVy.a2V5.aXY.dGV4dA.dGFn");
    expect(handler(passed)).toBe(passed.request);
    expect(Object.keys(passed.request.headers).sort()).toEqual([
      "authorization",
      "x-correlation-id",
      "x-flex-sealed",
    ]);
    expect(handler(event("aGVhZGVy.a2V5.aXY.dGV4dA"))).toMatchObject({
      statusCode: 400,
    });
  });

  it("bakes in the issuers it was built with", async () => {
    const config: ViewerRequestConfig = {
      ...CONFIG,
      issuers: [
        {
          issuer: "https://cognito-idp.eu-west-2.amazonaws.com/eu-west-2_other",
          clientIds: ["other-client"],
        },
      ],
    };
    const { handler } = await loadViewerRequestFunction(
      buildViewerRequestFunction(config),
    );
    const result = handler(
      viewerRequestEvent({
        headers: { authorization: `Bearer ${liveToken({ iss: ISSUER })}` },
      }),
    ) as CloudFrontResponse;

    expect(result.statusCode).toBe(401);
  });

  it("refuses to build a function larger than CloudFront allows", () => {
    const issuers = Array.from({ length: 200 }, (_, i) => ({
      issuer: `https://cognito-idp.eu-west-2.amazonaws.com/eu-west-2_pool${i}`,
      clientIds: [`client-${i}`],
    }));

    expect(() => buildViewerRequestFunction({ ...CONFIG, issuers })).toThrow(
      /The function is \d+ bytes; CloudFront allows 10240/,
    );
  });
});
