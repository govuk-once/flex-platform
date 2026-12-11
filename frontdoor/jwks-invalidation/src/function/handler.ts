// The JWKS invalidation function's Lambda handler. The public keys table's stream invokes it when
// the table changes, and it has CloudFront drop its copies of the key set. Every change gets the
// same invalidation, so the handler reads nothing of the event.

import { logTelemetry } from "@repo/cloudfront-js-utils/log-telemetry";
import type { InvocationContext } from "@repo/lambda-function";
import { invocationFields } from "@repo/lambda-function";
import { describeUnexpectedError } from "@repo/utils/describe-unexpected-error";

/** What the function does to AWS, so the handler itself is plain logic. */
export interface InvalidationPorts {
  /** The ID of the distribution that serves the key set, or nothing while there isn't one. */
  distributionId(): Promise<string | undefined>;
  /**
   * Has the distribution drop its copies of the key set, and gives the invalidation's ID. The
   * reference tells this invalidation from any other.
   */
  invalidate(distributionId: string, reference: string): Promise<string>;
}

// AWS's names for its errors, such as AccessDenied.
const ERROR_NAME = /^[A-Za-z][A-Za-z0-9]{0,63}$/;

// Why it failed, as a log may say it: the error's name, which for an answer from AWS is its code
// for it, and its source locations. Never the message, which can hold what AWS sent.
function failure(error: unknown): Record<string, unknown> {
  return {
    reason:
      error instanceof Error && ERROR_NAME.test(error.name)
        ? error.name
        : "unnamed_error",
    frames: describeUnexpectedError(error).frames,
  };
}

export function createHandler(ports: InvalidationPorts, now: () => Date) {
  return async (_event: unknown, context: InvocationContext): Promise<void> => {
    const lambdaFields = invocationFields(context);

    try {
      const distributionId = await ports.distributionId();
      if (distributionId === undefined) {
        // Before the distribution's stack first deploys: no copy of the key set exists to drop.
        logTelemetry(
          "INFO",
          "jwks_invalidation_skipped",
          { reason: "no_distribution" },
          lambdaFields,
        );
        return;
      }
      const invalidation = await ports.invalidate(
        distributionId,
        now().toISOString(),
      );
      logTelemetry("INFO", "jwks_invalidated", { invalidation }, lambdaFields);
    } catch (error) {
      logTelemetry(
        "ERROR",
        "jwks_invalidation_failed",
        failure(error),
        lambdaFields,
      );
      // Thrown, so Lambda counts the failure and gives the function the stream's records again.
      throw error;
    }
  };
}
