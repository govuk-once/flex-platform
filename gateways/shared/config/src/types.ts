import type { ScheduleScript, SecureClaim } from "@repo/gateway-core";

import type { DriverDefinition, HandlerOf, OperationFields } from "./driver.ts";

export type FieldPath = string; // NOSONAR: names what a log selection's strings are

export interface LogConfig {
  readonly input?: readonly FieldPath[];
  readonly output?: readonly FieldPath[];
}

// Only upstreamTimeout is enforced. Other fields are accepted but have no enforcement effect.
export interface PolicyConfig {
  readonly upstreamTimeout?: string;
  readonly circuitBreaker?: {
    readonly threshold?: number;
    readonly duration?: string;
  };
  readonly rateLimit?: {
    readonly rps?: number;
  };
}

// A type alias, not an interface: an operation's type intersects this with the driver's fields,
// and only an intersection of type literals is assignable to the `Record<string, unknown>` that
// stands for those fields in a driver-agnostic configuration. A driver's createExecutor relies
// on that to take its own configuration type.
export type BaseOperationConfig = {
  readonly log?: LogConfig;
  // Input path -> the caller token's claim it must equal. The gateway verifies the token first.
  readonly secure?: Readonly<Record<FieldPath, SecureClaim>>;
  readonly description?: string;
};

export type OperationConfig<D extends DriverDefinition = DriverDefinition> =
  BaseOperationConfig &
    OperationFields<D> & {
      // A custom handler for this operation, imported statically into the configuration and
      // typed against the driver, so the wrong driver's handler fails here.
      readonly handler?: HandlerOf<D>;
    };

type ScheduleFields = {
  // What the schedule does, for whoever reads the schedule or one of its alarms.
  readonly description: string;
  // When it runs: `cron(minutes hours day-of-month month day-of-week year)`, in UTC.
  readonly schedule: string;
  // How long one run may take: a whole number of seconds, and 15m at most. 60s when left out.
  readonly timeout?: string;
};

// A script that runs on a schedule, in a function of its own beside the gateway's. `secret` is
// what it may do with the gateway's secret, and leaving it out grants nothing. The script says
// which access it was written for by the context it takes, and the two must be the same: one
// written to write fails here in an entry that grants "read", and one written to read fails in an
// entry that grants "read-write". So the configuration, where access is reviewed, says it in
// full. `run` is a property, not a method, so that its parameter is checked strictly. The script
// is the default export of `schedules/<name>.ts`, which codegen checks: a schedule's function
// bundles that module alone, and the gateway's bundle leaves it out.
export type ScheduleConfig = ScheduleFields & GrantedScript;

// A script, and the access to the secret its entry grants it.
export type GrantedScript =
  | { readonly secret?: never; readonly run: ScheduleScript<"none"> }
  | { readonly secret: "read"; readonly run: ScheduleScript<"read"> }
  | {
      readonly secret: "read-write";
      readonly run: ScheduleScript<"read-write">;
    };

export type AnySchedules = Readonly<Record<string, ScheduleConfig>>;

export interface GatewayConfig<
  TDriver extends DriverDefinition,
  TOps extends Readonly<Record<string, OperationConfig<TDriver>>>,
  TSchedules extends AnySchedules = AnySchedules,
> {
  readonly id: string;
  readonly description?: string;
  readonly driver: TDriver;
  readonly policy?: PolicyConfig;
  readonly operations: TOps;
  // Scripts that run on a schedule, by name.
  readonly schedules?: TSchedules;
}
