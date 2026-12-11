import { loggableErrorName } from "@repo/utils/loggable-error-name";
import { startTimer } from "@repo/utils/start-timer";

import type { LogSink } from "./logging.ts";
import type { GatewayEvent, ScheduleRequestDetails } from "./telemetry.ts";

function logFetch(log: LogSink, details: ScheduleRequestDetails): void {
  const telemetry = {
    event: "gateway_schedule_fetched",
    details,
  } satisfies GatewayEvent;

  try {
    if (details.reason === undefined) {
      log.info({ telemetry }, "fetch: call answered");
    } else {
      log.warn({ telemetry }, "fetch: call failed");
    }
  } catch {
    // Logging never fails the request.
  }
}

// What a schedule's script is handed as `ctx.fetch`: the platform's own, held to the run. A request
// is aborted with the run, when the deadline nears or the run ends, as well as by any signal the
// script passes, on the request or in its options. Each request is one line, timed until its
// response's headers arrive, and answered whatever the status.
export function runFetch(run: AbortSignal, log: LogSink): typeof fetch {
  return async (input, init) => {
    const signals = [run];
    if (input instanceof Request) signals.push(input.signal);
    if (init?.signal) signals.push(init.signal);

    const elapsedMs = startTimer();

    try {
      // The one place the runtime reaches the network itself, which the `service` preset
      // otherwise refuses. A script runs rarely and may call any number of services that publish
      // no description, so it is handed `fetch` rather than a driver's transport, and checks what
      // it is sent itself.
      // eslint-disable-next-line no-restricted-globals -- see above
      const response = await fetch(input, {
        ...init,
        signal: AbortSignal.any(signals),
      });

      logFetch(log, { durationMs: elapsedMs() });

      return response;
    } catch (error: unknown) {
      logFetch(log, {
        durationMs: elapsedMs(),
        reason: loggableErrorName(error),
      });

      throw error;
    }
  };
}
