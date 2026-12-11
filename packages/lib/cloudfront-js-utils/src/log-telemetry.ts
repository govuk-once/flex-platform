/**
 * A line's `telemetry` field: one of its writer's fixed event names, and the details. Every writer
 * of telemetry gives it this shape, whatever writes the rest of its line, so a metric filter or a
 * query reads each event the same way.
 */
export interface Telemetry<Event extends string = string> {
  readonly event: Event;
  readonly details: object;
}

/**
 * What a telemetry line holds: the IDs that join it to the rest of the work, and
 * where it came from. Each has one name on every line that holds it, whoever writes the line.
 */
export interface TelemetryFields {
  /** The ID of one request, which every line of it holds. */
  readonly traceId?: string | undefined;
  /** CloudFront's ID for the request. */
  readonly frontdoorRequestId?: string | undefined;
  /** Lambda's ID for this invocation. */
  readonly lambdaRequestId?: string | undefined;
  /** The writer's own version. */
  readonly functionVersion?: string | undefined;
  readonly environment?: string | undefined;
  readonly domain?: string | undefined;
}

export function logTelemetry(
  level: "INFO" | "ERROR",
  event: string,
  details: object,
  telemetry: TelemetryFields,
): void {
  console.log(
    JSON.stringify({
      level,
      message: "telemetry",
      traceId: telemetry.traceId,
      frontdoorRequestId: telemetry.frontdoorRequestId,
      lambdaRequestId: telemetry.lambdaRequestId,
      functionVersion: telemetry.functionVersion,
      environment: telemetry.environment,
      domain: telemetry.domain,
      telemetry: { event, details } satisfies Telemetry,
    }),
  );
}
