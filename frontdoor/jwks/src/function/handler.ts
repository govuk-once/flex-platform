// The JWKS function's Lambda handler, behind its function URL. Every request gets the same answer,
// whatever its method, path or headers: the key set is public, and nothing in a request changes
// it. So the handler reads nothing of the event but CloudFront's ID for the request, for the log.

import { logTelemetry } from "@repo/cloudfront-js-utils/log-telemetry";
import { JWKS_MAX_AGE_SECONDS } from "@repo/frontdoor-shared/jwks";
import type { KeyTableItem } from "@repo/key-tables/item";
import { KeysRefused } from "@repo/key-tables/keys-refused";
import type {
  FunctionUrlEvent,
  FunctionUrlResult,
  InvocationContext,
} from "@repo/lambda-function";
import { invocationFields, invocationTraceId } from "@repo/lambda-function";
import { describeUnexpectedError } from "@repo/utils/describe-unexpected-error";
import { isFrontdoorRequestId } from "@repo/utils/is-frontdoor-request-id";
import { startTimer } from "@repo/utils/start-timer";

import { currentKeys } from "./keys.ts";

/**
 * The function URL's event, as far as the handler reads it: its headers, which an invocation that
 * came by no URL may not have.
 */
export type JwksRequest = Partial<Pick<FunctionUrlEvent, "headers">>;

/** What the function does to AWS, so the handler itself is plain logic. */
export interface JwksPorts {
  /** Reads every item of the public keys table, or fails. */
  read(): Promise<readonly KeyTableItem[]>;
}

// AWS's names for its errors, such as AccessDeniedException. No refusal of the function's own has
// this shape, so one is never read as the other.
const ERROR_NAME = /^[A-Za-z][A-Za-z0-9]{0,63}$/;

// Why a read failed, as a log may say it: the function's own reason, or the error's name, which
// for an answer from DynamoDB is AWS's code for it, and its source locations. Never the message,
// which can hold what the store sent, nor an item or a key.
function readFailure(error: unknown): Record<string, unknown> {
  if (error instanceof KeysRefused) return { reason: error.reason };
  return {
    reason:
      error instanceof Error && ERROR_NAME.test(error.name)
        ? error.name
        : "unnamed_error",
    frames: describeUnexpectedError(error).frames,
  };
}

// For a read that failed, and for a table with no key to give. Never an empty set, which a caller
// could keep, and take to mean there is nothing to encrypt to.
const UNAVAILABLE: FunctionUrlResult = {
  statusCode: 503,
  headers: {
    "content-type": "application/json",
    "cache-control": "no-store",
  },
  body: JSON.stringify({
    message: "Service unavailable",
    type: "server_error",
  }),
};

export function createHandler(ports: JwksPorts, now: () => Date) {
  return async (
    event: JwksRequest,
    context: InvocationContext,
  ): Promise<FunctionUrlResult> => {
    const elapsedMs = startTimer();

    // CloudFront sends its ID for the request that missed its cache, which joins these lines to
    // that request's access-log record. It is taken only in that ID's form, which holds no text
    // of a caller's. A fetch from CloudFront carries no trace from the Frontdoor, so it has its
    // own.
    const cloudFrontId = event.headers?.["x-amz-cf-id"];

    const lambdaFields = {
      traceId: invocationTraceId(context, now().getTime()),
      ...(isFrontdoorRequestId(cloudFrontId) && {
        frontdoorRequestId: cloudFrontId,
      }),
      ...invocationFields(context),
    };

    let keys;
    try {
      keys = currentKeys(
        await ports.read(),
        Math.floor(now().getTime() / 1000),
      );
    } catch (error) {
      logTelemetry(
        "ERROR",
        "jwks_read_failed",
        { durationMs: elapsedMs(), ...readFailure(error) },
        lambdaFields,
      );
      return UNAVAILABLE;
    }
    if (keys.length === 0) {
      logTelemetry(
        "ERROR",
        "jwks_no_current_key",
        { durationMs: elapsedMs() },
        lambdaFields,
      );
      return UNAVAILABLE;
    }
    logTelemetry(
      "INFO",
      "jwks_served",
      { durationMs: elapsedMs() },
      lambdaFields,
    );
    return {
      statusCode: 200,
      headers: {
        "content-type": "application/json",
        "cache-control": `public, max-age=${String(JWKS_MAX_AGE_SECONDS)}`,
      },
      body: JSON.stringify({ keys }),
    };
  };
}
