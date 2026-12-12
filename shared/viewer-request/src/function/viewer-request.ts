import type {
  CloudFrontRequest,
  CloudFrontResponse,
  ViewerRequestEvent,
  ViewerRequestOptions,
} from "@repo/cloudfront-function";
import {
  badRequest,
  isJsonRequest,
  isRepeated,
  methodNotAllowed,
  notFound,
  removePlatformHeaders,
  unauthorized,
  unsupportedMediaType,
} from "@repo/cloudfront-function";
import { traceIdFor } from "@repo/cloudfront-js-utils/trace-id-for";
import {
  CI_TOKEN_HEADER,
  CORRELATION_ID_HEADER,
} from "@repo/platform-contract/headers";

import { isCiPath } from "./ci-path.ts";
import { hasContentHash } from "./content-hash.ts";
import { logEvent } from "./telemetry.ts";
import { checkToken } from "./token.ts";
import type { ViewerRequestConfig } from "./types.ts";

// A pipeline sends what it uploads and releases with a POST, and reads how a release went with a
// GET, which has no body.
const ALLOWED_METHODS = ["GET", "POST"];

// The method is checked first, since its answer says nothing about the caller or the paths. The
// token is checked before the path, so a request without a valid token gets a 401 whatever its
// path, and learns nothing about which paths exist.
export function viewerRequest(
  event: ViewerRequestEvent,
  options: ViewerRequestOptions<ViewerRequestConfig>,
): CloudFrontRequest | CloudFrontResponse {
  const request = event.request;
  const headers = request.headers;

  const frontdoorRequestId = event.context.requestId;
  const traceId = traceIdFor(frontdoorRequestId, options.nowSeconds);

  // Before any check, so the access log's record of every request holds its trace ID, refused or
  // not.
  options.writeAccessLog(traceId);
  // The token's header is the one x-flex- header a caller sends. It is checked below.
  removePlatformHeaders(headers, [CI_TOKEN_HEADER]);
  // The edge's ID for the request, which the caller reads and every later hop logs.
  headers[CORRELATION_ID_HEADER] = { value: traceId };
  const requestIds = { traceId, frontdoorRequestId };

  if (!ALLOWED_METHODS.includes(request.method)) {
    logEvent("viewer_request_method_rejected", requestIds);
    return methodNotAllowed(traceId, ALLOWED_METHODS);
  }

  const token = headers[CI_TOKEN_HEADER];
  const rejection = isRepeated(token)
    ? ({ event: "viewer_request_token_invalid", reason: "repeated" } as const)
    : checkToken(token?.value, options.config, options.nowSeconds);
  if (rejection) {
    logEvent(rejection.event, requestIds, rejection.reason);
    return unauthorized(traceId);
  }

  if (!isCiPath(request.uri)) {
    logEvent("viewer_request_path_rejected", requestIds);
    return notFound(traceId);
  }

  // Only a POST sends a body. CloudFront signs a GET for the origin with no body's hash.
  if (request.method === "POST") {
    if (!isJsonRequest(request)) {
      logEvent("viewer_request_content_type_rejected", requestIds);
      return unsupportedMediaType(traceId);
    }

    if (!hasContentHash(request)) {
      logEvent("viewer_request_content_hash_rejected", requestIds);
      return badRequest(traceId);
    }
  }

  logEvent("viewer_request_token_validated", requestIds);
  return request;
}
