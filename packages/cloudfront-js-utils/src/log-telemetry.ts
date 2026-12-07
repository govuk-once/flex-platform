import { telemetryOf } from "./telemetry-of.ts";

// One log line for a function that writes through `console`: a level, the message `telemetry`, and
// the shared `telemetry` field. The details are values the platform derived, never text from a
// request.
export function logTelemetry(
  level: "INFO" | "ERROR",
  event: string,
  details: object,
): void {
  console.log(
    JSON.stringify({
      level: level,
      message: "telemetry",
      telemetry: telemetryOf(event, details),
    }),
  );
}
