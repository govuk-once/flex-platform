import { isJsonContentType } from "@repo/cloudfront-js-utils/is-json-content-type";
import { isRoutable } from "@repo/frontdoor-shared";
import type { InvocationContext } from "@repo/lambda-function";
import { invocationFields } from "@repo/lambda-function";
import {
  CORRELATION_ID_HEADER,
  SEALED_HEADER,
} from "@repo/platform-contract/headers";
import {
  isServedMethod,
  SERVED_METHODS,
} from "@repo/platform-contract/served-methods";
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
import type { RequestLog } from "./telemetry.ts";
import { requestLog } from "./telemetry.ts";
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
  readonly now: () => number;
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
    context: InvocationContext,
  ): Promise<CloudFrontRequest | CloudFrontResultResponse> => {
    const startedMs = options.now();

    const { config, request } = event.Records[0].cf;
    const traceId = requestTraceId(
      request.headers[CORRELATION_ID_HEADER]?.[0]?.value,
      config.requestId,
      startedMs / 1000,
    );
    const log = requestLog(
      {
        traceId,
        frontdoorRequestId: config.requestId,
        ...invocationFields(context),
      },
      { startedMs, now: options.now },
    );

    try {
      const bearer = authorizationToken(request.headers);
      if (!("token" in bearer)) {
        const event = bearer.missing
          ? "origin_request_token_missing"
          : "origin_request_token_invalid";
        log.outcome(event, { reason: bearer.reason });
        return unauthorized(traceId);
      }

      const verified = await options.verifyToken(bearer.token, log.keysFetched);

      if ("reason" in verified) {
        const event =
          verified.reason === "expired"
            ? "origin_request_token_expired"
            : "origin_request_token_invalid";
        log.outcome(event, { reason: verified.reason });
        return unauthorized(traceId);
      }

      // The CloudFront Function's checks again, since this is the step that signs.
      if (!isServedMethod(request.method)) {
        log.outcome("origin_request_method_rejected");
        return methodNotAllowed(traceId, SERVED_METHODS);
      }
      if (!isRoutable(request.uri)) {
        log.outcome("origin_request_path_rejected");
        return notFound(traceId);
      }
      // By the body itself, which the CloudFront Function can't see.
      if (request.body.data !== "" && !saysJson(request)) {
        log.outcome("origin_request_content_type_rejected");
        return unsupportedMediaType(traceId);
      }

      // After the token, so a caller without one learns nothing about which domains exist.
      const route = routeFor(request.uri, options.routes);
      if (route === undefined) {
        log.outcome("origin_request_route_unknown");
        return notFound(traceId);
      }

      // After the route, so the answer to a choice says nothing about which domains exist. Anyone
      // but a test user is refused, not ignored, so nobody believes a mock answered who didn't.
      const mocks = chosenMockGateways(
        request.headers,
        verified.issuer,
        options.mockGateways,
      );
      if ("refused" in mocks) {
        return refusedMockChoice(mocks.refused, log, traceId);
      }

      // What needs no key first, so a value the edge would never unseal costs no read.
      const sealedValues = request.headers[SEALED_HEADER] ?? [];
      let sealed: SealedValue | undefined;
      if (sealedValues.length > 0) {
        const read = readSealedValue(sealedValues, route.domain);
        if ("reason" in read) {
          log.outcome("origin_request_sealed_rejected", {
            reason: read.reason,
          });
          return badRequest(traceId);
        }
        sealed = read;
      }

      // No key to sign with fails the request, as anything else here does: nothing is forwarded
      // without the token. Together, so a cold start waits for the slower of the token and the
      // unsealing, not for both.
      const [callerToken, unsealed] = await Promise.all([
        options.signCallerToken(
          {
            pairwiseId: verified.pairwiseId,
            domain: route.domain,
            jti: config.requestId,
            mockGateways: mocks.gatewayIds,
            mockAnswers: mocks.answers,
          },
          log.signingKeysReadFailed,
        ),
        sealed === undefined ? undefined : options.unseal(sealed),
      ]);
      if (unsealed !== undefined && "reason" in unsealed) {
        log.outcome("origin_request_sealed_rejected", {
          reason: unsealed.reason,
          ...(unsealed.kid !== undefined && { sealingKeyId: unsealed.kid }),
        });
        return badRequest(traceId);
      }
      const forwarded = await forward(request, route, options.sign, {
        callerToken,
        ...(unsealed !== undefined && { unsealed: unsealed.value }),
      });
      log.outcome("origin_request_forwarded", {
        domain: route.domain,
        unsealed: unsealed !== undefined,
        ...(unsealed !== undefined && { sealingKeyId: unsealed.kid }),
      });
      return forwarded;
    } catch (error) {
      if (error instanceof UnsignableQuery) {
        log.outcome("origin_request_query_rejected", {
          reason: error.reason,
        });
        return badRequest(traceId);
      }
      log.failure(describeUnexpectedError(error));
      return internalError(traceId);
    }
  };
}

// Only a test user may choose, so anyone else is forbidden. Any other refusal is a choice that
// can't be made.
function refusedMockChoice(
  reason: MockGatewaysRefusal,
  log: RequestLog,
  traceId: string,
): CloudFrontResultResponse {
  log.outcome("origin_request_mock_gateways_rejected", { reason });
  return reason === "not_a_test_user"
    ? forbidden(traceId)
    : badRequest(traceId);
}

function saysJson(request: CloudFrontRequest): boolean {
  const values = request.headers["content-type"];
  return values?.length === 1 && isJsonContentType(values[0]?.value);
}
