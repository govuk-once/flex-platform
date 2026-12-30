// One log line per request, in the shape of the CloudFront Function's. Every value is a fixed
// code, a duration, an ID the platform or GitHub issued, a name from the config, a bundle's
// version, hash and length once each is checked, an object's version in the bucket, a count of
// test users, or a source location. Never the token, a claim a repository's admin can write, the
// caller's path, the address an upload is signed for, a test user's name or token, or a library's
// error text, which can quote a claim.

import type { TelemetryFields } from "@repo/cloudfront-js-utils/log-telemetry";
import { logTelemetry } from "@repo/cloudfront-js-utils/log-telemetry";
import { describeUnexpectedError } from "@repo/utils/describe-unexpected-error";
import { loggableErrorName } from "@repo/utils/loggable-error-name";

export type CiEventName =
  | "ci_token_missing"
  | "ci_token_invalid"
  | "ci_token_expired"
  | "ci_method_rejected"
  | "ci_route_unknown"
  | "ci_forbidden"
  | "ci_upload_not_accepted"
  | "ci_upload_invalid"
  | "ci_upload_version_taken"
  | "ci_upload_present"
  | "ci_upload_signed"
  | "ci_release_not_accepted"
  | "ci_release_invalid"
  | "ci_release_version_unknown"
  | "ci_release_bundle_missing"
  | "ci_release_queued"
  | "ci_release_status"
  | "ci_release_status_unknown"
  | "ci_plan_not_accepted"
  | "ci_plan_invalid"
  | "ci_plan"
  | "ci_test_users_not_accepted"
  | "ci_test_users_invalid"
  | "ci_test_users_created"
  | "ci_failed";

// What every line for the request holds: the IDs that join it to the rest of the request, and the
// function's time on it so far.
export interface RequestLine {
  readonly requestIds: TelemetryFields;
  readonly durationMs: number;
  /** How long fetching the issuer's keys took, when they were fetched for this request. */
  readonly keysFetchMs: number | undefined;
}

// A reason is a fixed code, or the name of the error that failed the request. The IDs are GitHub's,
// from a verified token. The environment and domain are there only once they are names the config
// holds.
export interface OutcomeDetails {
  readonly reason?: string;
  readonly repositoryId?: string;
  readonly ownerId?: string;
  /** A token may hold none. */
  readonly runId?: string | undefined;
  /** The commit the job runs for. A token may hold none. */
  readonly commit?: string | undefined;
  readonly environment?: string;
  readonly domain?: string;
  /** The version of the domain's code, as its pipeline names it. */
  readonly version?: string;
  /** The bundle's key in the bucket, which holds its domain and its hash. */
  readonly key?: string;
  readonly size?: number;
  /** The S3 version of the bundle's object a release is for. */
  readonly versionId?: string;
  /** The ID the release table holds a release under. */
  readonly releaseId?: string;
  /** Where the release table has the release. */
  readonly status?: string;
  /** What GuardDuty has tagged the release's bundle. */
  readonly scanStatus?: string;
  /** What a release would do, as the plan answered. */
  readonly plan?: string;
  /** The version the release table says is on `live`. */
  readonly liveVersion?: string;
  /** How many test users were made. */
  readonly count?: number;
}

// The environment and the domain are what the request is for, so they go at the line's top.
export function logOutcome(
  event: Exclude<CiEventName, "ci_failed">,
  { requestIds, durationMs, keysFetchMs }: RequestLine,
  { environment, domain, ...details }: OutcomeDetails = {},
): void {
  logTelemetry(
    "INFO",
    event,
    { durationMs, keysFetchMs, ...details },
    { ...requestIds, environment, domain },
  );
}

/** `details` is what the function knew of the request when it failed. */
export function logFailure(
  { requestIds, durationMs, keysFetchMs }: RequestLine,
  error: unknown,
  { environment, domain, ...details }: OutcomeDetails = {},
): void {
  logTelemetry(
    "ERROR",
    "ci_failed",
    {
      durationMs,
      keysFetchMs,
      ...details,
      reason: loggableErrorName(error),
      frames: describeUnexpectedError(error).frames,
    },
    { ...requestIds, environment, domain },
  );
}
