import type {
  DriverContext,
  DriverLogFields,
  DriverLogger,
  SecureClaims,
} from "@repo/gateway-core";
import { isScalar } from "@repo/utils/is-scalar";

import { GatewayError } from "./errors.ts";
import type { ResolvedPolicy } from "./policy.ts";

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

// Where a driver's lines go: a logger that already names the operation.
export interface DriverLogSink {
  info(fields: object, message: string): void;
  warn(fields: object, message: string): void;
}

const SILENT: DriverLogSink = { info: () => undefined, warn: () => undefined };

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
export function loggerUnder(key: string, sink: DriverLogSink): DriverLogger {
  return {
    info: (message, fields) => {
      sink.info(fieldsUnder(key, fields), message);
    },
    warn: (message, fields) => {
      sink.warn(fieldsUnder(key, fields), message);
    },
  };
}

export function driverLogger(sink: DriverLogSink): DriverLogger {
  return loggerUnder("driver", sink);
}

export function createDriverContext(
  policy: ResolvedPolicy,
  deadline: DeadlineProvider,
  caller: SecureClaims,
  reported: ReportedMeta = new Map(),
  log: DriverLogSink = SILENT,
): DriverContext {
  return {
    caller,
    log: driverLogger(log),
    meta(name: string, value: unknown): void {
      reported.set(name, value);
    },

    async upstream<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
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

      try {
        const result = await Promise.race([fn(signal), rejectOnAbort(signal)]);
        clearTimeout(timer);
        return result;
      } catch (err: unknown) {
        clearTimeout(timer);
        if (signal.aborted) {
          throw new GatewayError("UPSTREAM_TIMEOUT", "Upstream call timed out");
        }
        throw err;
      }
    },
  };
}
