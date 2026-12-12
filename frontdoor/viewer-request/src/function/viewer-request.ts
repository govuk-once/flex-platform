import type {
  CloudFrontRequest,
  CloudFrontResponse,
  FieldValue,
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
import { isRoutable } from "@repo/frontdoor-shared";
import { sealedValueParts } from "@repo/frontdoor-shared/sealed-value";
import {
  CORRELATION_ID_HEADER,
  MOCK_GATEWAYS_HEADER,
  SEALED_HEADER,
} from "@repo/platform-contract/headers";
import {
  isServedMethod,
  SERVED_METHODS,
} from "@repo/platform-contract/served-methods";

import { logEvent } from "./telemetry.ts";
import { checkToken } from "./token.ts";
import type { ViewerRequestConfig } from "./types.ts";

// The method is checked first, since its answer says nothing about the caller or the paths. The
// token is checked before the path, so a request without a valid token gets a 401 whatever its
// path, and learns nothing about which paths exist. A sealed value is checked last, for its form
// alone: Lambda@Edge holds the keys.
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
  // Read before the caller's x-flex- headers are removed: where there are no mocks to choose, a
  // request that names some is refused, not answered as if it hadn't.
  const choosesMocks = headers[MOCK_GATEWAYS_HEADER] !== undefined;
  // A caller's x-flex- headers are all removed but two. The app sends a sealed value, which is
  // checked below. A test user sends a choice of mocks, kept only where there are mocks to
  // choose: Lambda@Edge decides whether the caller may choose.
  removePlatformHeaders(
    headers,
    options.config.mockGateways
      ? [SEALED_HEADER, MOCK_GATEWAYS_HEADER]
      : [SEALED_HEADER],
  );
  // The edge's ID for the request, which the app reads and every later hop logs. The edge sends
  // no X-Amzn-Trace-Id: API Gateway rewrites that header before it checks a signature, so the
  // X-Ray trace starts there.
  headers[CORRELATION_ID_HEADER] = { value: traceId };
  const requestIds = { traceId, frontdoorRequestId };

  if (!isServedMethod(request.method)) {
    logEvent("viewer_request_method_rejected", requestIds);
    return methodNotAllowed(traceId, SERVED_METHODS);
  }

  const rejection = isRepeated(headers.authorization)
    ? ({ event: "viewer_request_token_invalid", reason: "repeated" } as const)
    : checkToken(
        headers.authorization?.value,
        options.config.issuers,
        options.nowSeconds,
      );
  if (rejection) {
    logEvent(rejection.event, requestIds, rejection.reason);
    return unauthorized(traceId);
  }

  if (choosesMocks && !options.config.mockGateways) {
    logEvent("viewer_request_mock_gateways_rejected", requestIds);
    return badRequest(traceId);
  }

  if (!isRoutable(request.uri)) {
    logEvent("viewer_request_path_rejected", requestIds);
    return notFound(traceId);
  }

  if (!isJsonRequest(request)) {
    logEvent("viewer_request_content_type_rejected", requestIds);
    return unsupportedMediaType(traceId);
  }

  const sealed = headers[SEALED_HEADER];
  if (sealed !== undefined) {
    const reason = sealedRejection(sealed);
    if (reason !== undefined) {
      logEvent("viewer_request_sealed_rejected", requestIds, reason);
      return badRequest(traceId);
    }
  }

  logEvent("viewer_request_token_validated", requestIds);
  return request;
}

// Why a sealed value isn't one, by its form alone, or undefined when it has the form of one.
function sealedRejection(sealed: FieldValue): string | undefined {
  if (isRepeated(sealed)) return "repeated";
  const read = sealedValueParts(sealed.value);
  return "reason" in read ? read.reason : undefined;
}
