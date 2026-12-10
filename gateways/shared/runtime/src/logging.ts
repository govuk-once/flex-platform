import type { DriverLogger } from "@repo/gateway-core";
import { isScalar } from "@repo/utils/is-scalar";
import type { Logger } from "pino";
import pino from "pino";

import { driverLogger } from "./context.ts";
import type { GatewayEnvironment } from "./environment.ts";
import type { CompiledPath } from "./field-path.ts";
import { resolvePath } from "./field-path.ts";

export interface LogSink {
  info(fields: object, message: string): void;
  warn(fields: object, message: string): void;
}

// Under the gateway's name, as Pino's `name` and as `gateway`, the field every part of the
// platform names a gateway by.
export function createLogger(gatewayId: string, environment?: string): Logger {
  return pino({ name: gatewayId }).child({
    gateway: gatewayId,
    ...(environment !== undefined && { environment }),
  });
}

// What the gateway logs as it starts, before any invocation: the reads it makes, and its driver's
// lines while its executor is created. The version is the environment's, since no context has
// given one yet.
export function createStartupLogger(
  gatewayId: string,
  { environment, functionVersion }: GatewayEnvironment,
): Logger {
  return createLogger(gatewayId, environment).child({ functionVersion });
}

// Where a driver logs while its executor is created: the lines a request's context would write,
// with no operation, since there is none yet.
export function createStartupLog(startup: Logger): DriverLogger {
  return driverLogger(startup);
}

// Log scalar leaves only, so a newly nested field needs its own allowlist entry. Null is a leaf
// a caller can read as one, where a number JSON cannot write is not: `NaN` and the infinities
// reach a log as null, which reads as a field that was null rather than one that was not logged.
function isLoggable(value: unknown): boolean {
  return value === null || isScalar(value);
}

// Always an object, empty when nothing matched, so a response log always carries the key.
export function pickFields(
  data: unknown,
  paths: readonly CompiledPath[],
): Record<string, unknown> {
  const result: Record<string, unknown> = {};

  for (const path of paths) {
    const matches = resolvePath(data, path.segments).filter(isLoggable);
    if (matches.length === 0) continue;
    result[path.raw] = path.wildcard ? matches : matches[0];
  }

  return result;
}
