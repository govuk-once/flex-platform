import type {
  CloudFrontResponse,
  ViewerRequestOptions,
} from "@repo/cloudfront-function";
import { traceIdFor } from "@repo/cloudfront-js-utils/trace-id-for";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { TestHeaders } from "../../test/helpers.ts";
import {
  CONFIG,
  NOW,
  REQUEST_ID,
  token,
  viewerRequestEvent,
} from "../../test/helpers.ts";
import type { ViewerRequestConfig } from "./types.ts";
import { viewerRequest } from "./viewer-request.ts";

const TRACE_ID = traceIdFor(REQUEST_ID, NOW);
const AUTHORIZATION = `Bearer ${token()}`;

let logLines: string[];
let accessLog: string[];

beforeEach(() => {
  logLines = [];
  accessLog = [];
  vi.spyOn(console, "log").mockImplementation((line: string) => {
    logLines.push(line);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

const OPTIONS: ViewerRequestOptions<ViewerRequestConfig> = {
  config: CONFIG,
  nowSeconds: NOW,
  writeAccessLog: (value) => {
    accessLog.push(value);
  },
};

function run(...args: Parameters<typeof viewerRequestEvent>) {
  return viewerRequest(viewerRequestEvent(...args), OPTIONS);
}

function loggedEvents(): unknown[] {
  return logLines.map((line) => JSON.parse(line) as unknown);
}

function telemetry(event: string, reason?: string) {
  return {
    level: "INFO",
    message: "telemetry",
    traceId: TRACE_ID,
    frontdoorRequestId: REQUEST_ID,
    telemetry: {
      event,
      details: reason === undefined ? {} : { reason },
    },
  };
}

function rejection(
  statusCode: number,
  message: string,
  type: string,
  extraHeaders: CloudFrontResponse["headers"] = {},
): CloudFrontResponse {
  return {
    statusCode,
    headers: {
      "content-type": { value: "application/json" },
      "x-rejected-by": { value: "cloudfront-function" },
      "x-correlation-id": { value: TRACE_ID },
      ...extraHeaders,
    },
    body: { encoding: "text", data: JSON.stringify({ message, type }) },
  };
}

const METHOD_NOT_ALLOWED = rejection(
  405,
  "Method not allowed",
  "client_error",
  { allow: { value: "GET, POST, PUT, PATCH, DELETE" } },
);
const UNAUTHORIZED = rejection(401, "Unauthorized", "auth_error");
const NOT_FOUND = rejection(404, "Not found", "client_error");
const UNSUPPORTED = rejection(415, "Unsupported media type", "client_error");
const BAD_REQUEST = rejection(400, "Bad request", "client_error");

// Five base64url parts, which is all the function asks of a sealed value.
const SEALED = "aGVhZGVy.a2V5.aXY.dGV4dA.dGFn";

describe("viewerRequest", () => {
  // Everything CloudFront sends survives, apart from the headers the function owns.
  it("passes a valid request on unchanged, under an ID of its own", () => {
    const event = viewerRequestEvent({
      headers: {
        authorization: AUTHORIZATION,
        accept: ["application/json", "text/html"],
        "user-agent": "GOV.UK app",
      },
    });
    const before = structuredClone(event.request);

    const result = viewerRequest(event, OPTIONS);

    expect(result).toEqual({
      ...before,
      headers: {
        ...before.headers,
        "x-correlation-id": { value: TRACE_ID },
      },
    });
    expect(loggedEvents()).toEqual([
      telemetry("viewer_request_token_validated"),
    ]);
    expect(accessLog).toEqual([TRACE_ID]);
  });

  // A caller who chose the trace could tie requests together, or force every one to be sampled.
  it("replaces or removes any trace context the caller sends", () => {
    const result = run({
      headers: {
        authorization: AUTHORIZATION,
        "x-amzn-trace-id": "Root=1-5759e988-bd862e3fe1be46a994272793;Sampled=1",
        "x-correlation-id": "f47ac10b-58cc-4372-a567-0e02b2c3d479",
        traceparent: "00-5759e988bd862e3fe1be46a994272793-53995c3f42cd8ad8-01",
        tracestate: "vendor=value",
      },
    });

    expect(result.headers).toEqual({
      authorization: { value: AUTHORIZATION },
      "x-correlation-id": { value: TRACE_ID },
    });
  });

  it("removes every x-flex- header a caller sends", () => {
    const result = run({
      headers: {
        authorization: AUTHORIZATION,
        "x-flex-secure": "forged",
        "x-flex-anything": "forged",
        "x-flexible": "kept",
      },
    });

    expect(Object.keys(result.headers).sort()).toEqual([
      "authorization",
      "x-correlation-id",
      "x-flexible",
    ]);
  });

  describe("a sealed value", () => {
    it("is the one x-flex- header a caller's request keeps", () => {
      const result = run({
        headers: {
          authorization: AUTHORIZATION,
          "x-flex-sealed": SEALED,
          "x-flex-unsealed": "forged",
          "x-flex-secure": "forged",
        },
      });

      expect(result.headers).toEqual({
        authorization: { value: AUTHORIZATION },
        "x-correlation-id": { value: TRACE_ID },
        "x-flex-sealed": { value: SEALED },
      });
      expect(loggedEvents()).toEqual([
        telemetry("viewer_request_token_validated"),
      ]);
    });

    it("passes one of 4,096 characters", () => {
      const sealed = `${"A".repeat(4096 - 21)}.a2V5.aXY.dGV4dA.dGFn`;
      const result = run({
        headers: { authorization: AUTHORIZATION, "x-flex-sealed": sealed },
      });

      expect(sealed).toHaveLength(4096);
      expect(result.headers["x-flex-sealed"]).toEqual({ value: sealed });
    });

    it.each<[string, string | readonly string[], string]>([
      ["sent twice", [SEALED, SEALED], "repeated"],
      [
        "over 4,096 characters",
        `${"A".repeat(4097 - 21)}.a2V5.aXY.dGV4dA.dGFn`,
        "too_long",
      ],
      ["empty", "", "malformed"],
      ["of four parts", "aGVhZGVy.a2V5.aXY.dGV4dA", "malformed"],
      ["of six parts", `${SEALED}.dGFn`, "malformed"],
      ["with an empty part", "aGVhZGVy..aXY.dGV4dA.dGFn", "malformed"],
      ["not base64url", "aGVhZGVy.a2V5.a+Y.dGV4dA.dGFn", "malformed"],
      ["padded", "aGVhZGVy.a2V5.aXY=.dGV4dA.dGFn", "malformed"],
      // A value a caller made up, which must reach no log.
      ["plain text", "SYNTHETIC_SEALED_VALUE", "malformed"],
    ])("answers one %s with a 400, and logs only why", (_, sealed, reason) => {
      const result = run({
        headers: { authorization: AUTHORIZATION, "x-flex-sealed": sealed },
      });

      expect(result).toEqual(BAD_REQUEST);
      expect(loggedEvents()).toEqual([
        telemetry("viewer_request_sealed_rejected", reason),
      ]);
      expect(logLines.join("\n")).not.toContain("SYNTHETIC");
    });

    // A caller with no token learns nothing of what a sealed value must be.
    it.each<[string, Parameters<typeof viewerRequestEvent>[0], number]>([
      ["the token", { headers: { "x-flex-sealed": "malformed" } }, 401],
      [
        "the path",
        {
          uri: "/elsewhere",
          headers: {
            authorization: AUTHORIZATION,
            "x-flex-sealed": "malformed",
          },
        },
        404,
      ],
      [
        "the content type",
        {
          method: "POST",
          headers: {
            authorization: AUTHORIZATION,
            "x-flex-sealed": "malformed",
          },
        },
        415,
      ],
    ])("is checked after %s", (_, event, statusCode) => {
      expect(run(event)).toMatchObject({ statusCode });
    });
  });

  describe("a choice of mock gateways", () => {
    const choosing = {
      authorization: AUTHORIZATION,
      "x-flex-mock-gateways": "udp",
    };
    const withMocks = {
      ...OPTIONS,
      config: { ...CONFIG, mockGateways: true },
    };

    it("is refused where the environment has no mock gateways", () => {
      expect(run({ headers: choosing })).toEqual(BAD_REQUEST);
      expect(loggedEvents()).toEqual([
        telemetry("viewer_request_mock_gateways_rejected"),
      ]);
    });

    it("is refused there however it is written, and only once the token is valid", () => {
      expect(
        run({ headers: { ...choosing, "x-flex-mock-gateways": ["", "udp"] } }),
      ).toEqual(BAD_REQUEST);
      expect(run({ headers: { "x-flex-mock-gateways": "udp" } })).toEqual(
        UNAUTHORIZED,
      );
    });

    it("is passed on where the environment has them, for Lambda@Edge to judge", () => {
      const event = viewerRequestEvent({ headers: choosing });
      const result = viewerRequest(event, withMocks);

      expect(result).toBe(event.request);
      expect(event.request.headers["x-flex-mock-gateways"]).toEqual({
        value: "udp",
      });
      expect(event.request.headers["x-flex-secure"]).toBeUndefined();
    });

    it("leaves every other x-flex- header removed where the environment has them", () => {
      const event = viewerRequestEvent({
        headers: { ...choosing, "x-flex-secure": "forged" },
      });
      viewerRequest(event, withMocks);

      expect(Object.keys(event.request.headers).sort()).toEqual([
        "authorization",
        "x-correlation-id",
        "x-flex-mock-gateways",
      ]);
    });
  });

  // Each outcome's whole response, and one log line naming it, with nothing from the request.
  it.each<{
    case: string;
    uri?: string;
    method?: string;
    headers: TestHeaders;
    response: CloudFrontResponse;
    event: string;
    reason?: string;
  }>([
    {
      case: "no token",
      headers: {},
      response: UNAUTHORIZED,
      event: "viewer_request_token_missing",
      reason: "no-header",
    },
    {
      case: "a malformed token",
      headers: { authorization: `${AUTHORIZATION}.c2VjcmV0LXNlZ21lbnQ` },
      response: UNAUTHORIZED,
      event: "viewer_request_token_invalid",
      reason: "segments",
    },
    {
      case: "an expired token",
      headers: { authorization: `Bearer ${token({}, { exp: NOW })}` },
      response: UNAUTHORIZED,
      event: "viewer_request_token_expired",
      reason: "expired",
    },
    {
      case: "a repeated authorization header",
      headers: { authorization: [AUTHORIZATION, "Bearer forged"] },
      response: UNAUTHORIZED,
      event: "viewer_request_token_invalid",
      reason: "repeated",
    },
    {
      case: "no token and no valid path",
      uri: "/nowhere",
      headers: {},
      response: UNAUTHORIZED,
      event: "viewer_request_token_missing",
      reason: "no-header",
    },
    {
      case: "a method the platform doesn't serve",
      method: "OPTIONS",
      headers: { authorization: AUTHORIZATION },
      response: METHOD_NOT_ALLOWED,
      event: "viewer_request_method_rejected",
    },
    {
      case: "a method the platform doesn't serve, with no token",
      method: "HEAD",
      headers: {},
      response: METHOD_NOT_ALLOWED,
      event: "viewer_request_method_rejected",
    },
    {
      case: "a path without a valid domain name",
      uri: "/app/udp.evil.example/v1",
      headers: { authorization: AUTHORIZATION },
      response: NOT_FOUND,
      event: "viewer_request_path_rejected",
    },
    {
      case: "a body that isn't JSON",
      method: "POST",
      headers: {
        authorization: AUTHORIZATION,
        "content-length": "12",
        "content-type": "text/plain",
      },
      response: UNSUPPORTED,
      event: "viewer_request_content_type_rejected",
    },
  ])("answers $case", ({ uri, method, headers, response, event, reason }) => {
    const result = run({
      headers,
      ...(uri === undefined ? {} : { uri }),
      ...(method === undefined ? {} : { method }),
    });

    expect(result).toEqual(response);
    expect(loggedEvents()).toEqual([telemetry(event, reason)]);
    expect(accessLog).toEqual([TRACE_ID]);
    expect(logLines.join("")).not.toContain(token());
  });

  describe("a request with a body", () => {
    function post(headers: TestHeaders) {
      return run({
        method: "POST",
        headers: { authorization: AUTHORIZATION, ...headers },
      });
    }

    it.each<[string, TestHeaders]>([
      [
        "it's text, by content length",
        { "content-length": "12", "content-type": "text/plain" },
      ],
      [
        "it's text, by chunked transfer",
        { "transfer-encoding": "chunked", "content-type": "text/plain" },
      ],
      ["it has no content type", { "content-length": "12" }],
      [
        "its content type is repeated",
        {
          "content-length": "12",
          "content-type": ["application/json", "text/plain"],
        },
      ],
      [
        "its content length is repeated",
        { "content-length": ["12", "0"], "content-type": "application/json" },
      ],
      [
        "its transfer encoding is repeated",
        {
          "transfer-encoding": ["chunked", "identity"],
          "content-type": "application/json",
        },
      ],
      [
        "it's a JSON look-alike",
        { "content-length": "12", "content-type": "application/jsonp" },
      ],
      [
        "it's another JSON type",
        {
          "content-length": "12",
          "content-type": "application/json-patch+json",
        },
      ],
    ])("refuses it when %s", (_, headers) => {
      expect(post(headers)).toEqual(UNSUPPORTED);
    });

    it.each([
      "application/json",
      "application/json; charset=utf-8",
      "Application/JSON",
    ])("passes with content type %s", (contentType) => {
      const result = post({
        "content-length": "12",
        "content-type": contentType,
      });

      expect(result).not.toHaveProperty("statusCode");
    });

    it("passes JSON that announces no length, as HTTP/2 and HTTP/3 allow", () => {
      const result = post({ "content-type": "application/json" });

      expect(result).not.toHaveProperty("statusCode");
    });
  });

  describe("a method that carries a body", () => {
    it.each(["PATCH", "POST", "PUT"])(
      "refuses %s without JSON, even when no body is announced",
      (method) => {
        const result = run({
          method,
          headers: { authorization: AUTHORIZATION },
        });

        expect(result).toEqual(UNSUPPORTED);
      },
    );
  });

  describe("a method that carries no body", () => {
    it.each(["DELETE", "GET"])(
      "passes %s without a body whatever its content type",
      (method) => {
        const result = run({
          method,
          headers: { authorization: AUTHORIZATION, "content-length": "0" },
        });

        expect(result).not.toHaveProperty("statusCode");
      },
    );

    it("refuses a DELETE announcing a body that isn't JSON", () => {
      const result = run({
        method: "DELETE",
        headers: {
          authorization: AUTHORIZATION,
          "content-length": "12",
          "content-type": "text/plain",
        },
      });

      expect(result).toEqual(UNSUPPORTED);
    });
  });

  describe("the methods", () => {
    it.each(["DELETE", "GET", "PATCH", "POST", "PUT"])(
      "passes %s",
      (method) => {
        const result = run({
          method,
          headers: {
            authorization: AUTHORIZATION,
            "content-type": "application/json",
          },
        });

        expect(result).not.toHaveProperty("statusCode");
      },
    );

    // CloudFront passes on any method a viewer sends, in any case, and HTTP methods are
    // case-sensitive.
    it.each(["HEAD", "OPTIONS", "CONNECT", "TRACE", "get", "PROPFIND"])(
      "refuses %s with a 405 naming the methods it serves",
      (method) => {
        expect(
          run({ method, headers: { authorization: AUTHORIZATION } }),
        ).toEqual(METHOD_NOT_ALLOWED);
      },
    );
  });
});
