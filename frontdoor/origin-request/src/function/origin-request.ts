import { isJsonContentType } from "@repo/cloudfront-js-utils/is-json-content-type";
import { ALLOWED_METHODS, isRoutable } from "@repo/frontdoor-shared";
import { SEALED_HEADER } from "@repo/frontdoor-shared/sealed-value";
import { describeUnexpectedError } from "@repo/utils/describe-unexpected-error";

import { authorizationToken } from "./authorization.ts";
import type { SignCallerToken } from "./caller-token.ts";
import { forward } from "./forward.ts";
import {
  chosenMockGateways,
  type MockGatewaysRefusal,
} from "./mock-gateways.ts";
import {
  badRequest,
  forbidden,
  internalError,
  methodNotAllowed,
  notFound,
  unauthorized,
  unsupportedMediaType,
} from "./responses.ts";
import { routeFor, type Routes } from "./route.ts";
import { readSealedValue, type SealedValue } from "./sealed-value.ts";
import { type SignRequest, UnsignableQuery } from "./sign.ts";
import type { RequestIds } from "./telemetry.ts";
import { logFailure, logOutcome } from "./telemetry.ts";
import type { VerifyToken } from "./token.ts";
import { requestTraceId } from "./trace-id.ts";
import type {
  CloudFrontRequest,
  CloudFrontResultResponse,
  MockGatewaysConfig,
  OriginRequestEvent,
} from "./types.ts";
import type { Unseal } from "./unseal.ts";

export interface OriginRequestOptions {
  readonly verifyToken: VerifyToken;
  readonly routes: Routes;
  readonly sign: SignRequest;
  readonly signCallerToken: SignCallerToken;
  readonly unseal: Unseal;
  readonly mockGateways: MockGatewaysConfig | null;
}

// Verify the token, route the request to its domain, sign the caller token, unseal a sealed value
// if the request carries one, and sign the request. A query that can't be signed and a sealed
// value that can't be unsealed are the caller's fault, each answered with a 400. Every other error
// after reading the IDs is answered with a 500, so the runtime never prints an error, whose text
// can hold a claim, and nothing unsigned is ever forwarded. If reading the IDs failed, CloudFront
// would answer the request itself and forward nothing.
export function createOriginRequestHandler(options: OriginRequestOptions) {
  return async (
    event: OriginRequestEvent,
  ): Promise<CloudFrontRequest | CloudFrontResultResponse> => {
    const { config, request } = event.Records[0].cf;
    const ids: RequestIds = {
      traceId: requestTraceId(
        request.headers["x-correlation-id"]?.[0]?.value,
        config.requestId,
        Date.now() / 1000,
      ),
      requestId: config.requestId,
    };

    try {
      const bearer = authorizationToken(request.headers);
      if (!("token" in bearer)) {
        const event = bearer.missing
          ? "origin_request_token_missing"
          : "origin_request_token_invalid";
        logOutcome(event, ids, { reason: bearer.reason });
        return unauthorized(ids.traceId);
      }

      const verified = await options.verifyToken(bearer.token);
      if ("reason" in verified) {
        const event =
          verified.reason === "expired"
            ? "origin_request_token_expired"
            : "origin_request_token_invalid";
        logOutcome(event, ids, { reason: verified.reason });
        return unauthorized(ids.traceId);
      }

      // The CloudFront Function's checks again, since this is the step that signs.
      if (!ALLOWED_METHODS.includes(request.method)) {
        logOutcome("origin_request_method_rejected", ids);
        return methodNotAllowed(ids.traceId, ALLOWED_METHODS);
      }
      if (!isRoutable(request.uri)) {
        logOutcome("origin_request_path_rejected", ids);
        return notFound(ids.traceId);
      }
      // By the body itself, which the CloudFront Function can't see.
      if (request.body.data !== "" && !saysJson(request)) {
        logOutcome("origin_request_content_type_rejected", ids);
        return unsupportedMediaType(ids.traceId);
      }

      // After the token, so a caller without one learns nothing about which domains exist.
      const route = routeFor(request.uri, options.routes);
      if (route === undefined) {
        logOutcome("origin_request_route_unknown", ids);
        return notFound(ids.traceId);
      }

      // After the route, so the answer to a choice says nothing about which domains exist. Anyone
      // but a test user is refused, not ignored, so nobody believes a mock answered who didn't.
      const mocks = chosenMockGateways(
        request.headers,
        verified.issuer,
        options.mockGateways,
      );
      if ("refused" in mocks) return refusedMockChoice(mocks.refused, ids);

      // What needs no key first, so a value the edge would never unseal costs no read.
      const sealedValues = request.headers[SEALED_HEADER] ?? [];
      let sealed: SealedValue | undefined;
      if (sealedValues.length > 0) {
        const read = readSealedValue(sealedValues, route.domain);
        if ("reason" in read) {
          logOutcome("origin_request_sealed_rejected", ids, {
            reason: read.reason,
          });
          return badRequest(ids.traceId);
        }
        sealed = read;
      }

      // No key to sign with fails the request, as anything else here does: nothing is forwarded
      // without the token. Together, so a cold start waits for the slower of the token and the
      // unsealing, not for both.
      const [callerToken, unsealed] = await Promise.all([
        options.signCallerToken({
          pairwiseId: verified.pairwiseId,
          jti: config.requestId,
          mockGateways: mocks.gatewayIds,
        }),
        sealed === undefined ? undefined : options.unseal(sealed),
      ]);
      if (unsealed !== undefined && "reason" in unsealed) {
        logOutcome("origin_request_sealed_rejected", ids, {
          reason: unsealed.reason,
          ...(unsealed.kid !== undefined && { sealingKeyId: unsealed.kid }),
        });
        return badRequest(ids.traceId);
      }
      const forwarded = await forward(request, route, options.sign, {
        callerToken,
        ...(unsealed !== undefined && { unsealed: unsealed.value }),
      });
      logOutcome("origin_request_forwarded", ids, {
        domain: route.domain,
        unsealed: unsealed !== undefined,
        ...(unsealed !== undefined && { sealingKeyId: unsealed.kid }),
      });
      return forwarded;
    } catch (error) {
      if (error instanceof UnsignableQuery) {
        logOutcome("origin_request_query_rejected", ids, {
          reason: error.reason,
        });
        return badRequest(ids.traceId);
      }
      logFailure(ids, describeUnexpectedError(error));
      return internalError(ids.traceId);
    }
  };
}

// Only a test user may choose, so anyone else is forbidden. Any other refusal is a choice that
// can't be made.
function refusedMockChoice(
  reason: MockGatewaysRefusal,
  ids: RequestIds,
): CloudFrontResultResponse {
  logOutcome("origin_request_mock_gateways_rejected", ids, { reason });
  return reason === "not_a_test_user"
    ? forbidden(ids.traceId)
    : badRequest(ids.traceId);
}

function saysJson(request: CloudFrontRequest): boolean {
  const values = request.headers["content-type"];
  return values?.length === 1 && isJsonContentType(values[0]?.value);
}
