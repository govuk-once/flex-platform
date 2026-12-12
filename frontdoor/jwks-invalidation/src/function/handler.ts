// The JWKS invalidation function's Lambda handler. The public keys table's stream invokes it when
// the table changes, and it has CloudFront drop its copies of the key set. Every change gets the
// same invalidation, so the handler reads the event only for the log: which keys changed.

import { logTelemetry } from "@repo/cloudfront-js-utils/log-telemetry";
import type { KEY_ID_ATTRIBUTE } from "@repo/key-tables/item";
import type { InvocationContext } from "@repo/lambda-function";
import { invocationFields, invocationTraceId } from "@repo/lambda-function";
import { isKeyId } from "@repo/platform-contract/key-id";
import { describeUnexpectedError } from "@repo/utils/describe-unexpected-error";
import { sortedNames } from "@repo/utils/sorted-names";
import { startTimer } from "@repo/utils/start-timer";

export interface KeysStreamEvent {
  readonly Records: readonly {
    readonly dynamodb?: {
      // The table's key: a key's ID, or the name of the item that counts the table's changes.
      readonly Keys?: {
        readonly [name in typeof KEY_ID_ATTRIBUTE]?: { readonly S?: string };
      };
    };
  }[];
}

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

// The keys the batch changed, by ID, which join this line to key rotation's lines for them. Only
// a value of a key ID's form is logged, which leaves out the table's item that counts its changes.
function changedKeys(event: KeysStreamEvent): string[] {
  const keyIds = new Set<string>();

  for (const record of event.Records) {
    const keyId = record.dynamodb?.Keys?.keyId?.S;
    if (keyId !== undefined && isKeyId(keyId)) keyIds.add(keyId);
  }

  return sortedNames(keyIds);
}

export function createHandler(ports: InvalidationPorts, now: () => Date) {
  return async (
    event: KeysStreamEvent,
    context: InvocationContext,
  ): Promise<void> => {
    const elapsedMs = startTimer();

    // No request starts an invalidation, so its line has a trace made for it.
    const lambdaFields = {
      traceId: invocationTraceId(context, now().getTime()),
      ...invocationFields(context),
    };

    const keyIds = changedKeys(event);

    const details = () => ({ durationMs: elapsedMs(), keyIds });

    try {
      const distributionId = await ports.distributionId();
      if (distributionId === undefined) {
        // Before the distribution's stack first deploys: no copy of the key set exists to drop.
        logTelemetry(
          "INFO",
          "jwks_invalidation_skipped",
          { ...details(), reason: "no_distribution" },
          lambdaFields,
        );
        return;
      }
      const invalidation = await ports.invalidate(
        distributionId,
        now().toISOString(),
      );
      logTelemetry(
        "INFO",
        "jwks_invalidated",
        { ...details(), invalidation },
        lambdaFields,
      );
    } catch (error) {
      logTelemetry(
        "ERROR",
        "jwks_invalidation_failed",
        { ...details(), ...failure(error) },
        lambdaFields,
      );
      // Thrown, so Lambda counts the failure and gives the function the stream's records again.
      throw error;
    }
  };
}
