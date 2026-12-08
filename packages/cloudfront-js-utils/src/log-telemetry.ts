/**
 * A line's `telemetry` field: one of its writer's fixed event names, and the details. Every writer
 * of telemetry gives it this shape, whatever writes the rest of its line, so a metric filter or a
 * query reads each event the same way.
 */
export interface Telemetry<Event extends string = string> {
  readonly event: Event;
  readonly details: object;
}

// One log line for a function that writes through `console`: a level, the message `telemetry`, and
// the `telemetry` field. The details are values the platform derived, never text from a request.
export function logTelemetry(
  level: "INFO" | "ERROR",
  event: string,
  details: object,
): void {
  console.log(
    JSON.stringify({
      level,
      message: "telemetry",
      telemetry: { event, details } satisfies Telemetry,
    }),
  );
}
