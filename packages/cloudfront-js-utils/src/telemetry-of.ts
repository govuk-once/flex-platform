/** A line's `telemetry` field: one of its writer's fixed event names, and the details. */
export interface Telemetry<Event extends string = string> {
  readonly event: Event;
  readonly details: object;
}

// Every function that writes telemetry writes this shape, whatever writes the rest of its line, so
// a metric filter or a query reads each event the same way.
export function telemetryOf<Event extends string>(
  event: Event,
  details: object,
): Telemetry<Event> {
  return { event, details };
}
