import type { DriverLogger } from "@repo/gateway-core";
import type { Logger } from "pino";
import pino from "pino";

import { driverLogger } from "./context.ts";
import type { GatewayEnvironment } from "./environment.ts";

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
