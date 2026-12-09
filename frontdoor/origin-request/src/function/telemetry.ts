// One log line per request, in the CloudFront Function's shape. Every value is a fixed code, an ID
// the platform derived, or a source location. Never the token, its claims, a sealed value or what
// it holds, or a library's error text, which can quote a claim.

import { logTelemetry } from "@repo/cloudfront-js-utils/log-telemetry";
import type { UnexpectedErrorSummary } from "@repo/utils/describe-unexpected-error";

export type OriginRequestEventName =
  | "origin_request_forwarded"
  | "origin_request_route_unknown"
  | "origin_request_method_rejected"
  | "origin_request_path_rejected"
  | "origin_request_content_type_rejected"
  | "origin_request_query_rejected"
  | "origin_request_sealed_rejected"
  | "origin_request_mock_gateways_rejected"
  | "origin_request_token_missing"
  | "origin_request_token_invalid"
  | "origin_request_token_expired"
  | "origin_request_failed";

// The two IDs that join this line to the rest of the request: the trace ID every hop logs, and
// the request ID in CloudFront's own logs.
export interface RequestIds {
  readonly traceId: string;
  readonly requestId: string;
}

// A reason is a fixed code. A domain is a name from the config, never the caller's path. A sealing
// key's ID is one the private keys table holds, never one only a sealed value names.
export interface OutcomeDetails {
  readonly reason?: string;
  readonly domain?: string;
  /** Whether a forwarded request carries a value the edge unsealed. */
  readonly unsealed?: boolean;
  readonly sealingKeyId?: string;
}

export function logOutcome(
  event: Exclude<OriginRequestEventName, "origin_request_failed">,
  ids: RequestIds,
  details: OutcomeDetails = {},
): void {
  logTelemetry("INFO", event, { ...ids, ...details });
}

export function logFailure(
  ids: RequestIds,
  error: UnexpectedErrorSummary,
): void {
  logTelemetry("ERROR", "origin_request_failed", {
    ...ids,
    frames: error.frames,
  });
}
