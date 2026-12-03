import type {
  CloudFrontRequest,
  CloudFrontResponse,
  FieldValue,
  ViewerRequestEvent,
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
import { ALLOWED_METHODS, isRoutable } from "@repo/frontdoor-shared";
import {
  SEALED_HEADER,
  sealedValueParts,
} from "@repo/frontdoor-shared/sealed-value";

import { logEvent } from "./telemetry.ts";
import { checkToken } from "./token.ts";
import type { ViewerRequestConfig } from "./types.ts";

// The method is checked first, since its answer says nothing about the caller or the paths. The
// token is checked before the path, so a request without a valid token gets a 401 whatever its
// path, and learns nothing about which paths exist. A sealed value is checked last, for its form
// alone: Lambda@Edge holds the keys.
export function viewerRequest(
  event: ViewerRequestEvent,
  config: ViewerRequestConfig,
  nowSeconds: number,
): CloudFrontRequest | CloudFrontResponse {
  const request = event.request;
  const headers = request.headers;

  const requestId = event.context.requestId;
  const traceId = traceIdFor(requestId, nowSeconds);
  // The app sends one x-flex- header, a sealed value, which is checked below. A caller's others
  // are all removed.
  removePlatformHeaders(headers, [SEALED_HEADER]);
  // The edge's ID for the request, which the app reads and every later hop logs. The edge sends
  // no X-Amzn-Trace-Id: API Gateway rewrites that header before it checks a signature, so the
  // X-Ray trace starts there.
  headers["x-correlation-id"] = { value: traceId };
  const ids = { traceId, requestId };

  if (!ALLOWED_METHODS.includes(request.method)) {
    logEvent("viewer_request_method_rejected", ids);
    return methodNotAllowed(traceId, ALLOWED_METHODS);
  }

  const rejection = isRepeated(headers.authorization)
    ? ({ event: "viewer_request_token_invalid", reason: "repeated" } as const)
    : checkToken(headers.authorization?.value, config.issuers, nowSeconds);
  if (rejection) {
    logEvent(rejection.event, ids, rejection.reason);
    return unauthorized(traceId);
  }

  if (!isRoutable(request.uri)) {
    logEvent("viewer_request_path_rejected", ids);
    return notFound(traceId);
  }

  if (!isJsonRequest(request)) {
    logEvent("viewer_request_content_type_rejected", ids);
    return unsupportedMediaType(traceId);
  }

  const sealed = headers[SEALED_HEADER];
  if (sealed !== undefined) {
    const reason = sealedRejection(sealed);
    if (reason !== undefined) {
      logEvent("viewer_request_sealed_rejected", ids, reason);
      return badRequest(traceId);
    }
  }

  logEvent("viewer_request_token_validated", ids);
  return request;
}

// Why a sealed value isn't one, by its form alone, or undefined when it has the form of one.
function sealedRejection(sealed: FieldValue): string | undefined {
  if (isRepeated(sealed)) return "repeated";
  const read = sealedValueParts(sealed.value);
  return "reason" in read ? read.reason : undefined;
}
