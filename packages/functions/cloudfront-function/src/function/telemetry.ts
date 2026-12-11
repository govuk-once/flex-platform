// One log line per request, in a fixed shape. Function logs all land in us-east-1, so a metric
// filter can count each event.

import { logTelemetry } from "@repo/cloudfront-js-utils/log-telemetry";

// The two IDs that join this line to the rest of the request: the trace ID every later hop logs,
// and CloudFront's ID for the request, which its own logs hold.
export interface RequestIds {
  readonly traceId: string;
  readonly frontdoorRequestId: string;
}

// The event is one of a function's own fixed names. The details are a fixed reason code, never
// text from the request.
export function logOutcome(
  event: string,
  requestIds: RequestIds,
  reason?: string,
): void {
  const details: Record<string, string> = {};
  if (reason !== undefined) details.reason = reason;
  logTelemetry("INFO", event, details, requestIds);
}
