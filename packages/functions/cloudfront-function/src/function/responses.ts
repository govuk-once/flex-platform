import {
  CORRELATION_ID_HEADER,
  REJECTED_BY_HEADER,
} from "@repo/platform-contract/headers";

import type { CloudFrontResponse } from "./event.ts";

// What a function answers when it refuses a request, in one shape wherever it runs. The type is
// what kind of failure it is, which tells the caller how to handle it. The status says which one.
type ErrorType = "auth_error" | "client_error";

export function methodNotAllowed(
  traceId: string,
  allowed: readonly string[],
): CloudFrontResponse {
  const response = rejection(
    405,
    "Method not allowed",
    "client_error",
    traceId,
  );
  response.headers.allow = { value: allowed.join(", ") };
  return response;
}

export function badRequest(traceId: string): CloudFrontResponse {
  return rejection(400, "Bad request", "client_error", traceId);
}

// The GOV.UK app relies on the Frontdoor's 401 exactly, so it never changes.
export function unauthorized(traceId: string): CloudFrontResponse {
  return rejection(401, "Unauthorized", "auth_error", traceId);
}

export function notFound(traceId: string): CloudFrontResponse {
  return rejection(404, "Not found", "client_error", traceId);
}

export function unsupportedMediaType(traceId: string): CloudFrontResponse {
  return rejection(415, "Unsupported media type", "client_error", traceId);
}

function rejection(
  statusCode: number,
  message: string,
  type: ErrorType,
  traceId: string,
): CloudFrontResponse {
  const headers: CloudFrontResponse["headers"] = {
    "content-type": { value: "application/json" },
  };
  headers[REJECTED_BY_HEADER] = { value: "cloudfront-function" };
  headers[CORRELATION_ID_HEADER] = { value: traceId };
  return {
    statusCode,
    headers,
    body: { encoding: "text", data: JSON.stringify({ message, type }) },
  };
}
