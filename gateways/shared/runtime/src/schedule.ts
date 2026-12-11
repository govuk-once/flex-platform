import { traceIdFor } from "@repo/cloudfront-js-utils/trace-id-for";
import type { GrantedScript } from "@repo/gateway-config";
import type { ScheduleContext } from "@repo/gateway-core";
import { describeUnexpectedError } from "@repo/utils/describe-unexpected-error";
import { type Env, requiredEnv } from "@repo/utils/required-env";
import { startTimer } from "@repo/utils/start-timer";

import { loggerUnder } from "./context.ts";
import { isDeclaredError } from "./errors.ts";
import type { LogSink } from "./logging.ts";
import { createLogger } from "./logging.ts";
import { runFetch } from "./schedule-fetch.ts";
import { secretRegion } from "./secret-provider.ts";
import {
  createSecretReader,
  createSecretsClient,
  createSecretWriter,
} from "./secret-store.ts";
import type { GatewayEvent } from "./telemetry.ts";
import { readGatewayRegion, readUpstreamSecretArn } from "./upstream-target.ts";

// Where a schedule's deployment gives it its own address. It is required and has no fallback,
// not even the gateway's FLEX_UPSTREAM_TARGET, which a schedule never reads.
export const SCHEDULE_TARGET_ENV = "FLEX_SCHEDULE_TARGET";

// Time kept back at the end of a run, as a gateway's request keeps it, so a run that overruns is
// logged before Lambda stops the function.
const DEADLINE_SAFETY_MARGIN_MS = 500;

// What Lambda passes a handler beside its event, of which a run reads only this.
export interface ScheduleInvocation {
  readonly awsRequestId: string;
  readonly functionVersion: string;
  getRemainingTimeInMillis(): number;
}

export type ScheduleHandler = (
  event: unknown,
  invocation: ScheduleInvocation,
) => Promise<void>;

// A run's context before the secret, which its entry's access decides.
type RunContext = Omit<ScheduleContext<"none">, "access">;
type Start = (ctx: RunContext, log: LogSink) => Promise<void>;

class RanOutOfTime extends Error {}

// Builds the context the entry's access says, whatever the script expected: a script with no
// access is given no secret, and one with `"read"` is given no update. The secret's ARN is read
// only for an entry that grants access. Its client is built once, and each run's secret logs
// through that run's logger.
function starter(name: string, entry: GrantedScript, env: Env): Start {
  switch (entry.secret) {
    case undefined: {
      const { run } = entry;
      return (ctx) => run({ ...ctx, access: "none" });
    }
    case "read": {
      const { run } = entry;
      const [arn, client] = secretAt(env);

      return (ctx, log) =>
        run({
          ...ctx,
          access: "read",
          secret: createSecretReader(arn, client, log),
        });
    }
    case "read-write": {
      const { run } = entry;
      const [arn, client] = secretAt(env);

      return (ctx, log) =>
        run({
          ...ctx,
          access: "read-write",
          secret: createSecretWriter(arn, client, log),
        });
    }
    default:
      throw new TypeError(
        `Schedule "${name}" must give its secret access as "read" or "read-write", or not at all`,
      );
  }
}

function secretAt(env: Env) {
  const arn = readUpstreamSecretArn(env);
  const region = secretRegion(arn, readGatewayRegion(env));
  return [arn, createSecretsClient(region)] as const;
}

// One of a gateway's schedules, as its generated entry point gives it: the script it imported from
// the schedule's own module, and what codegen read from the configuration. The configuration
// itself isn't imported, so neither the driver nor the operations' handlers reach the bundle.
export type ScheduleToRun = {
  readonly gatewayId: string;
  readonly name: string;
} & GrantedScript;

// The Lambda handler for one of a gateway's schedules. Everything is checked as the function
// starts: the schedule has a script, its address and environment are set, and, where it has
// access, the secret's ARN is in the function's region. Nothing is read from AWS until a run.
export function createScheduleHandler(
  schedule: ScheduleToRun,
  env: Env = process.env,
): ScheduleHandler {
  const { gatewayId, name } = schedule;
  // The generated entry point is JavaScript, so nothing has typechecked what it passes.
  if (!gatewayId || typeof gatewayId !== "string") {
    throw new TypeError("A schedule needs its gateway's id");
  }
  if (!name || typeof name !== "string") {
    throw new TypeError(`A schedule of gateway "${gatewayId}" needs a name`);
  }
  if (typeof schedule.run !== "function") {
    throw new TypeError(`Schedule "${name}" has no function to run`);
  }
  const target = requiredEnv(SCHEDULE_TARGET_ENV, env);
  const start = starter(name, schedule, env);
  const logger = createLogger(gatewayId, requiredEnv("FLEX_ENVIRONMENT", env));

  return async (_event, invocation): Promise<void> => {
    const elapsedMs = startTimer();

    const { awsRequestId, functionVersion } = invocation;

    const log = logger.child({
      schedule: name,
      traceId: traceIdFor(awsRequestId, Date.now() / 1000),
      lambdaRequestId: awsRequestId,
      functionVersion,
    });

    const ended = () => ({ durationMs: elapsedMs() });

    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Rejects at the deadline, aborting the run's signal first. A script that ignores the signal
    // is no longer waited for.
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => {
          controller.abort();
          reject(new RanOutOfTime());
        },
        Math.max(
          0,
          invocation.getRemainingTimeInMillis() - DEADLINE_SAFETY_MARGIN_MS,
        ),
      );
    });

    log.info(
      {
        telemetry: {
          event: "gateway_schedule_started",
          details: {},
        } satisfies GatewayEvent,
      },
      "Schedule run started",
    );
    try {
      await Promise.race([
        start(
          {
            signal,
            log: loggerUnder("script", log),
            fetch: runFetch(signal, log),
            target,
          },
          log,
        ),
        deadline,
      ]);
    } catch (err: unknown) {
      try {
        if (err instanceof RanOutOfTime) {
          log.error(
            {
              telemetry: {
                event: "gateway_schedule_timed_out",
                details: ended(),
              } satisfies GatewayEvent,
            },
            "Schedule run ran out of time",
          );
        } else if (isDeclaredError(err)) {
          log.error(
            {
              telemetry: {
                event: "gateway_schedule_failed",
                details: { ...ended(), code: err.code },
              } satisfies GatewayEvent,
            },
            err.message,
          );
        } else {
          // Nothing declared this error, so nothing about it is known to be safe to log.
          log.error(
            {
              telemetry: {
                event: "gateway_schedule_failed",
                details: {
                  ...ended(),
                  frames: describeUnexpectedError(err).frames,
                },
              } satisfies GatewayEvent,
            },
            "Schedule run failed",
          );
        }
      } catch {
        // The run still fails below.
      }
      // Never the script's error: Lambda's runtime logs whatever a handler throws, message and
      // stack, and this one says only which schedule failed. The line above says why.
      // eslint-disable-next-line preserve-caught-error -- a cause would carry the script's error
      throw new Error(`Schedule "${name}" failed`);
    } finally {
      clearTimeout(timer);
      // Ends what the script left running, so nothing it started carries on into a later run of
      // the same function.
      controller.abort();
    }
    log.info(
      {
        telemetry: {
          event: "gateway_schedule_finished",
          details: ended(),
        } satisfies GatewayEvent,
      },
      "Schedule run finished",
    );
  };
}
