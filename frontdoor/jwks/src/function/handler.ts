// The JWKS function's Lambda handler, behind its function URL. Every request gets the same answer,
// whatever its method, path or headers: the key set is public, and nothing in a request changes
// it. So the handler reads nothing of the event.

import { logTelemetry } from "@repo/cloudfront-js-utils/log-telemetry";
import type { InvocationContext } from "@repo/lambda-function";
import { invocationFields } from "@repo/lambda-function";
import { describeUnexpectedError } from "@repo/utils/describe-unexpected-error";

import { currentKeys, type KeyItem, KeysRefused } from "./keys.ts";
import { type FunctionUrlResult, JWKS_MAX_AGE_SECONDS } from "./types.ts";

/** What the function does to AWS, so the handler itself is plain logic. */
export interface JwksPorts {
  /** Reads every item of the public keys table, or fails. */
  read(): Promise<readonly KeyItem[]>;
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
    _event: unknown,
    context: InvocationContext,
  ): Promise<FunctionUrlResult> => {
    const lambdaFields = invocationFields(context);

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
        readFailure(error),
        lambdaFields,
      );
      return UNAVAILABLE;
    }
    if (keys.length === 0) {
      logTelemetry("ERROR", "jwks_no_current_key", {}, lambdaFields);
      return UNAVAILABLE;
    }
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
