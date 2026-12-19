// One log line per request, in the CloudFront Function's shape. Every value is a fixed code, an ID
// the platform derived, a duration, a source location, or an error's name, checked against the
// form of one. Never the token, its claims, a sealed value or what it holds, or a library's error
// text, which can quote a claim.

import type { TelemetryFields } from "@repo/cloudfront-js-utils/log-telemetry";
import { logTelemetry } from "@repo/cloudfront-js-utils/log-telemetry";
import type { OnKeysFetched } from "@repo/jwt-verifier";
import type { UnexpectedErrorSummary } from "@repo/utils/describe-unexpected-error";

import type { OnSigningKeysReadFailed } from "./caller-token.ts";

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

// A reason is a fixed code. A domain is a name from the config, never the caller's path. A sealing
// key's ID is one the private keys table holds, never one only a sealed value names.
export interface OutcomeDetails {
  readonly reason?: string;
  readonly domain?: string;
  /** Whether a forwarded request carries a value the edge unsealed. */
  readonly unsealed?: boolean;
  readonly sealingKeyId?: string;
}

export interface RequestLogOptions {
  readonly startedMs: number;
  readonly now: () => number;
}

export interface RequestLog {
  readonly keysFetched: OnKeysFetched;
  readonly signingKeysReadFailed: OnSigningKeysReadFailed;
  readonly outcome: (
    event: Exclude<OriginRequestEventName, "origin_request_failed">,
    details?: OutcomeDetails,
  ) => void;
  readonly failure: (error: UnexpectedErrorSummary) => void;
}

export function requestLog(
  requestIds: TelemetryFields,
  { startedMs, now }: RequestLogOptions,
): RequestLog {
  let keysFetchMs: number | undefined;
  // Why a read of the signing keys failed, if this request reports it.
  let signingKeysReadFailed: string | undefined;

  const timings = () => ({
    durationMs: now() - startedMs,
    keysFetchMs,
    signingKeysReadFailed,
  });

  return {
    keysFetched: (durationMs) => {
      keysFetchMs = (keysFetchMs ?? 0) + durationMs;
    },
    signingKeysReadFailed: (reason) => {
      signingKeysReadFailed = reason;
    },
    outcome: (event, { domain, ...details } = {}) => {
      logTelemetry(
        "INFO",
        event,
        { ...timings(), ...details },
        { ...requestIds, domain },
      );
    },
    failure: (error) => {
      logTelemetry(
        "ERROR",
        "origin_request_failed",
        { ...timings(), frames: error.frames },
        requestIds,
      );
    },
  };
}
