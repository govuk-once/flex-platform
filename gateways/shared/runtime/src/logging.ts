import type { DriverLogger } from "@repo/gateway-core";
import { isScalar } from "@repo/utils/is-scalar";
import type { Logger } from "pino";
import pino from "pino";

import { driverLogger } from "./context.ts";
import type { CompiledPath } from "./field-path.ts";
import { resolvePath } from "./field-path.ts";

// Under the gateway's name, as Pino's `name` and as `gateway`, the field every part of the
// platform names a gateway by.
export function createLogger(gatewayId: string, environment?: string): Logger {
  return pino({ name: gatewayId }).child({
    gateway: gatewayId,
    ...(environment !== undefined && { environment }),
  });
}

// Where a driver logs while its executor is created: the lines a request's context would write,
// under the gateway's name, with no operation, since there is none yet.
export function createStartupLog(
  gatewayId: string,
  environment: string,
): DriverLogger {
  return driverLogger(createLogger(gatewayId, environment));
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
