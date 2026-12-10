import type {
  DriverContext,
  DriverLogFields,
  DriverLogger,
  SecureClaims,
  UpstreamAttempt,
  UpstreamResult,
} from "@repo/gateway-core";
import { isErrorCode } from "@repo/gateway-core";
import { isScalar } from "@repo/utils/is-scalar";
import { startTimer } from "@repo/utils/start-timer";

import { GatewayError, isDeclaredError } from "./errors.ts";
import type { LogSink } from "./logging.ts";
import type { ResolvedPolicy } from "./policy.ts";
import type { GatewayEvent, UpstreamCalledDetails } from "./telemetry.ts";

export interface DeadlineProvider {
  remainingMs(): number;
}

function rejectOnAbort(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(new Error("aborted")), {
      once: true,
    });
  });
}

// What a driver reported about one exchange, as it reported it. No value here is trusted: the
// handler decides what of it a caller and a log see. The names are the driver's own.
export type ReportedMeta = Map<string, unknown>;

const SILENT: LogSink = { info: () => undefined, warn: () => undefined };

export interface UpstreamTotals {
  callCount: number;
  durationMs: number;
}

// The names of the matched operation's outcomes. Only `has` is read, so the handler passes the
// operation's own validators, keyed by outcome.
type OutcomeNames = Pick<ReadonlySet<string>, "has">;

// What a driver reports is kept only if it is one of the operation's outcomes or an error code, so
// the line never holds text the driver wrote, such as a status or a message.
function acceptedResult(
  result: unknown,
  outcomes: OutcomeNames,
): UpstreamResult | undefined {
  if (result == null || typeof result !== "object") return undefined;

  if (
    "outcome" in result &&
    typeof result.outcome === "string" &&
    outcomes.has(result.outcome)
  ) {
    return { outcome: result.outcome };
  }

  if ("code" in result && isErrorCode(result.code)) {
    return { code: result.code };
  }

  return undefined;
}

function logUpstreamCall(
  log: LogSink,
  details: UpstreamCalledDetails,
  { failed = false }: { failed?: boolean } = {},
): void {
  const telemetry = {
    event: "gateway_upstream_called",
    details,
  } satisfies GatewayEvent;

  try {
    if (failed) {
      log.warn({ telemetry }, "upstream: call failed");
    } else if (details.code !== undefined) {
      log.warn({ telemetry }, "upstream: call answered with an error");
    } else {
      log.info({ telemetry }, "upstream: call answered");
    }
  } catch {
    // Logging never fails the call.
  }
}

// Scalars only, whatever JavaScript code passes, and under a key of their own, so a field cannot
// stand in for the runtime's own, such as `operation` or `msg`.
function fieldsUnder(key: string, fields: DriverLogFields | undefined): object {
  if (fields === undefined) return {};
  const kept = Object.fromEntries(
    Object.entries(fields).filter(
      ([, value]) => value === null || isScalar(value),
    ),
  );
  return Object.keys(kept).length === 0 ? {} : { [key]: kept };
}

// A logger for code the runtime calls, which keeps that code's fields under `key`.
export function loggerUnder(key: string, sink: LogSink): DriverLogger {
  return {
    info: (message, fields) => {
      sink.info(fieldsUnder(key, fields), message);
    },
    warn: (message, fields) => {
      sink.warn(fieldsUnder(key, fields), message);
    },
  };
}

export function driverLogger(sink: LogSink): DriverLogger {
  return loggerUnder("driver", sink);
}

export function createDriverContext(
  policy: ResolvedPolicy,
  deadline: DeadlineProvider,
  caller: SecureClaims,
  reported: ReportedMeta = new Map(),
  log: LogSink = SILENT,
  upstreamTotals: UpstreamTotals = { callCount: 0, durationMs: 0 },
  outcomes: OutcomeNames = new Set(),
): DriverContext {
  return {
    caller,
    log: driverLogger(log),
    meta(name: string, value: unknown): void {
      reported.set(name, value);
    },

    async upstream<T>(
      fn: (signal: AbortSignal, attempt: UpstreamAttempt) => Promise<T>,
    ): Promise<T> {
      const remaining = deadline.remainingMs();
      if (remaining <= 0) {
        throw new GatewayError(
          "UPSTREAM_TIMEOUT",
          "Deadline exhausted before the upstream call",
        );
      }

      const budget = Math.min(policy.timeoutMs, remaining);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), budget);
      const { signal } = controller;

      let result: UpstreamResult | undefined;

      let replayed = false;

      let credentialsRefused = false;

      const attempt: UpstreamAttempt = {
        answeredWith: (answer) => {
          result = acceptedResult(answer, outcomes);
        },
        replayed: () => {
          replayed = true;
        },
        credentialsRefused: () => {
          credentialsRefused = true;
        },
      };

      upstreamTotals.callCount += 1;

      const elapsedMs = startTimer();

      const recordDuration = (): number => {
        const durationMs = elapsedMs();

        upstreamTotals.durationMs += durationMs;

        return durationMs;
      };

      try {
        const value = await Promise.race([
          fn(signal, attempt),
          rejectOnAbort(signal),
        ]);

        clearTimeout(timer);
        logUpstreamCall(log, {
          durationMs: recordDuration(),
          replayed,
          credentialsRefused,
          ...result,
        });

        return value;
      } catch (err: unknown) {
        clearTimeout(timer);

        const error = signal.aborted
          ? new GatewayError("UPSTREAM_TIMEOUT", "Upstream call timed out")
          : err;

        logUpstreamCall(
          log,
          {
            durationMs: recordDuration(),
            replayed,
            credentialsRefused,
            code: isDeclaredError(error) ? error.code : "INTERNAL",
          },
          { failed: true },
        );

        throw error;
      }
    },
  };
}
