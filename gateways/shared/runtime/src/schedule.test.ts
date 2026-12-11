import type { GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import {
  PutSecretValueCommand,
  SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";
import { traceIdFor } from "@repo/cloudfront-js-utils/trace-id-for";
import type { GrantedScript } from "@repo/gateway-config";
import type { ScheduleContext, ScheduleScript } from "@repo/gateway-core";
import {
  afterEach,
  assert,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { GatewayError } from "./errors.ts";
import type { ScheduleInvocation, ScheduleToRun } from "./schedule.ts";
import { createScheduleHandler } from "./schedule.ts";

const ARN = "arn:aws:secretsmanager:eu-west-2:123456789012:secret:dvla-AbCdEf";

const ENV = {
  FLEX_ENVIRONMENT: "development",
  FLEX_SCHEDULE_TARGET: "https://schedule.test",
  FLEX_UPSTREAM_SECRET_ARN: ARN,
  AWS_REGION: "eu-west-2",
};

const NOW = Date.parse("2026-12-10T12:00:00Z");

const INVOCATION: ScheduleInvocation = {
  awsRequestId: "run-1",
  functionVersion: "$LATEST",
  getRemainingTimeInMillis: () => 60_000,
};

// The fixture gateway's schedule "tidy", as its generated entry point gives it.
function gateway(entry: GrantedScript): ScheduleToRun {
  return { gatewayId: "fixture", name: "tidy", ...entry };
}

function noAccess(run: ScheduleScript<"none">) {
  return gateway({ run });
}

// The context a script was run with.
async function contextOf<TAccess extends "none" | "read" | "read-write">(
  entry: GrantedScript,
): Promise<ScheduleContext<TAccess>> {
  let seen: unknown;
  const run = (ctx: unknown) => {
    seen = ctx;
    return Promise.resolve();
  };
  await createScheduleHandler(gateway({ ...entry, run }), ENV)(
    undefined,
    INVOCATION,
  );
  assert.isObject(seen);
  return seen as ScheduleContext<TAccess>;
}

async function failure(promise: Promise<unknown>): Promise<Error> {
  const err = await promise.then(
    () => "did not reject",
    (e: unknown) => e,
  );
  assert.instanceOf(err, Error);
  return err;
}

// -- Stdout capture -----------------------------------------------------------

let stdoutChunks: string[];

beforeEach(() => {
  stdoutChunks = [];
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    stdoutChunks.push(
      typeof chunk === "string" ? chunk : (chunk as Buffer).toString(),
    );
    return true;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function capturedOutput(): string {
  return stdoutChunks.join("");
}

function capturedRecords(): Record<string, unknown>[] {
  return capturedOutput()
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

// Answers Secrets Manager locally: every read returns `value`, and every write is recorded.
function secretStore(value: unknown) {
  return vi
    .spyOn(SecretsManagerClient.prototype, "send")
    .mockImplementation(((command: GetSecretValueCommand) =>
      Promise.resolve(
        command instanceof PutSecretValueCommand
          ? {}
          : { SecretString: JSON.stringify(value) },
      )) as never);
}

// -- Tests --------------------------------------------------------------------

describe("createScheduleHandler", () => {
  describe("as the function starts", () => {
    it.each([
      ["no gateway id", { gatewayId: "" }, "A schedule needs its gateway's id"],
      ["no name", { name: "" }, 'A schedule of gateway "fixture" needs a name'],
    ])("refuses a schedule with %s", (_label, missing, message) => {
      const schedule = { ...noAccess(() => Promise.resolve()), ...missing };
      expect(() => createScheduleHandler(schedule, ENV)).toThrow(message);
    });

    it("refuses a schedule with no function to run", () => {
      const config = gateway({ run: "tidy" } as never);
      expect(() => createScheduleHandler(config, ENV)).toThrow(
        'Schedule "tidy" has no function to run',
      );
    });

    it("refuses access it doesn't know", () => {
      const config = gateway({
        secret: "write",
        run: () => Promise.resolve(),
      } as never);
      expect(() => createScheduleHandler(config, ENV)).toThrow(
        /must give its secret access as "read" or "read-write"/,
      );
    });

    it.each([
      ["unset", undefined],
      ["blank", "  "],
    ])("refuses a target that is %s", (_label, target) => {
      const env = { ...ENV, FLEX_SCHEDULE_TARGET: target };
      expect(() =>
        createScheduleHandler(
          noAccess(() => Promise.resolve()),
          env,
        ),
      ).toThrow("Environment variable FLEX_SCHEDULE_TARGET must be set");
    });

    it("refuses a schedule with no environment", () => {
      const env = { ...ENV, FLEX_ENVIRONMENT: undefined };

      expect(() =>
        createScheduleHandler(
          noAccess(() => Promise.resolve()),
          env,
        ),
      ).toThrow("Environment variable FLEX_ENVIRONMENT must be set");
    });

    it("doesn't take the gateway's upstream target in place of its own", () => {
      const env = {
        ...ENV,
        FLEX_SCHEDULE_TARGET: undefined,
        FLEX_UPSTREAM_TARGET: "https://upstream.test",
      };
      expect(() =>
        createScheduleHandler(
          noAccess(() => Promise.resolve()),
          env,
        ),
      ).toThrow(/FLEX_SCHEDULE_TARGET/);
    });

    it.each(["read", "read-write"] as const)(
      "refuses %s access with no secret ARN",
      (secret) => {
        const config = gateway({
          secret,
          run: () => Promise.resolve(),
        });
        const env = { ...ENV, FLEX_UPSTREAM_SECRET_ARN: undefined };
        expect(() => createScheduleHandler(config, env)).toThrow(
          "Environment variable FLEX_UPSTREAM_SECRET_ARN must be set",
        );
      },
    );

    it("refuses a secret outside the function's region", () => {
      const config = gateway({
        secret: "read",
        run: () => Promise.resolve(),
      });
      const env = { ...ENV, AWS_REGION: "eu-west-1" };
      expect(() => createScheduleHandler(config, env)).toThrow(
        /in the gateway's region, eu-west-1, not eu-west-2/,
      );
    });

    it("reads no secret ARN for a schedule without access", () => {
      const env = {
        FLEX_ENVIRONMENT: "development",
        FLEX_SCHEDULE_TARGET: "https://schedule.test",
      };

      expect(() =>
        createScheduleHandler(
          noAccess(() => Promise.resolve()),
          env,
        ),
      ).not.toThrow();
    });
  });

  describe("the context", () => {
    it("gives no access no secret, and the schedule's own target", async () => {
      const ctx = await contextOf<"none">({
        run: () => Promise.resolve(),
      });
      expect(ctx.access).toBe("none");
      expect(ctx.target).toBe("https://schedule.test");
      expect(ctx).not.toHaveProperty("secret");
      expect(ctx.signal).toBeInstanceOf(AbortSignal);
      expect(ctx.fetch).toBeTypeOf("function");
    });

    it("gives read access a secret it can read and not update", async () => {
      const send = secretStore({ password: "SYNTHETIC_PASSWORD" });
      const ctx = await contextOf<"read">({
        secret: "read",
        run: () => Promise.resolve(),
      });
      expect(ctx.access).toBe("read");
      expect(ctx.secret).not.toHaveProperty("update");
      await expect(ctx.secret.read()).resolves.toEqual({
        password: "SYNTHETIC_PASSWORD",
      });
      expect(send).toHaveBeenCalledTimes(1);
    });

    it("gives read-write access a secret it can update", async () => {
      const send = secretStore({});
      const ctx = await contextOf<"read-write">({
        secret: "read-write",
        run: () => Promise.resolve(),
      });
      expect(ctx.access).toBe("read-write");
      await ctx.secret.update({ password: "SYNTHETIC_PASSWORD" });
      expect(send.mock.calls.at(-1)?.[0]).toBeInstanceOf(PutSecretValueCommand);
    });

    it("sends each request with the run's signal", async () => {
      const fetch = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(() => Promise.resolve(new Response("{}")));
      let runSignal: AbortSignal | undefined;
      await createScheduleHandler(
        noAccess(async (ctx) => {
          runSignal = ctx.signal;
          await ctx.fetch(ctx.target);
        }),
        ENV,
      )(undefined, INVOCATION);

      const sent = fetch.mock.calls[0]?.[1]?.signal;
      assert.instanceOf(sent, AbortSignal);
      // The run has ended, so its signal, and the request's with it, are aborted.
      expect(runSignal?.aborted).toBe(true);
      expect(sent.aborted).toBe(true);
    });
  });

  describe("a run", () => {
    it("logs its start and its end, with the gateway, the schedule, the run's IDs and the duration", async () => {
      vi.useFakeTimers({ toFake: ["Date"], now: NOW });

      await createScheduleHandler(
        noAccess(() => Promise.resolve()),
        ENV,
      )(undefined, INVOCATION);

      const [started, finished] = capturedRecords();
      const ids = {
        name: "fixture",
        gateway: "fixture",
        environment: "development",
        schedule: "tidy",
        traceId: traceIdFor("run-1", NOW / 1000),
        lambdaRequestId: "run-1",
        functionVersion: "$LATEST",
      };

      expect(started).toMatchObject({
        ...ids,
        msg: "Schedule run started",
        telemetry: { event: "gateway_schedule_started", details: {} },
      });
      expect(finished).toMatchObject({
        ...ids,
        msg: "Schedule run finished",
        telemetry: {
          event: "gateway_schedule_finished",
          details: { durationMs: expect.any(Number) as unknown },
        },
      });
      expect(finished?.traceId).toBe(started?.traceId);
      expect(started).not.toHaveProperty("runId");
      expect(started).not.toHaveProperty("domain");
    });

    it("gives each run a trace of its own", async () => {
      const handler = createScheduleHandler(
        noAccess(() => Promise.resolve()),
        ENV,
      );

      await handler(undefined, INVOCATION);
      await handler(undefined, { ...INVOCATION, awsRequestId: "run-2" });

      const traceIds = new Set(capturedRecords().map(({ traceId }) => traceId));

      expect(traceIds.size).toBe(2);
    });

    it("logs each request the script makes and each access to the secret, under the run", async () => {
      vi.spyOn(globalThis, "fetch").mockImplementation(() =>
        Promise.resolve(new Response("{}")),
      );

      secretStore({ password: "SYNTHETIC_PASSWORD" });

      await createScheduleHandler(
        gateway({
          secret: "read-write",
          run: async (ctx) => {
            await ctx.fetch(ctx.target);
            await ctx.secret.update({ password: "SYNTHETIC_NEW_PASSWORD" });
          },
        }),
        ENV,
      )(undefined, INVOCATION);

      const lines = capturedRecords();

      expect(
        lines.map((line) => (line.telemetry as { event: string }).event),
      ).toEqual([
        "gateway_schedule_started",
        "gateway_schedule_fetched",
        "gateway_schedule_secret_accessed",
        "gateway_schedule_secret_accessed",
        "gateway_schedule_finished",
      ]);

      for (const line of lines) {
        expect(line).toMatchObject({
          schedule: "tidy",
          traceId: lines[0]?.traceId,
          lambdaRequestId: "run-1",
        });
      }

      expect(capturedOutput()).not.toContain("SYNTHETIC");
    });

    it("keeps a script's scalar fields under script, beside the schedule", async () => {
      await createScheduleHandler(
        noAccess((ctx) => {
          ctx.log.info("Checked the credential", {
            ageDays: 12,
            schedule: "other",
            nested: { secret: "SYNTHETIC" } as never,
          });
          return Promise.resolve();
        }),
        ENV,
      )(undefined, INVOCATION);

      const line = capturedRecords().find(
        (record) => record.msg === "Checked the credential",
      );
      expect(line).toMatchObject({
        schedule: "tidy",
        lambdaRequestId: "run-1",
        script: { ageDays: 12, schedule: "other" },
      });
      expect(capturedOutput()).not.toContain("SYNTHETIC");
    });

    it("aborts the run's signal before the deadline", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      let abortedAt: number | undefined;
      let elapsed = 0;
      const handler = createScheduleHandler(
        noAccess(
          (ctx) =>
            new Promise<void>((resolve) => {
              ctx.signal.addEventListener("abort", () => {
                abortedAt = elapsed;
                resolve();
              });
            }),
        ),
        ENV,
      );
      const run = handler(undefined, {
        awsRequestId: "run-1",
        functionVersion: "$LATEST",
        getRemainingTimeInMillis: () => 2_000,
      });
      const settled = run.catch(() => undefined);
      elapsed = 1_499;
      await vi.advanceTimersByTimeAsync(1_499);
      expect(abortedAt).toBeUndefined();
      elapsed = 1_500;
      await vi.advanceTimersByTimeAsync(1);
      expect(abortedAt).toBe(1_500);
      await settled;
    });

    it("fails a run that outlasts the deadline, without waiting for the script", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const handler = createScheduleHandler(
        noAccess(() => new Promise<void>(() => undefined)),
        ENV,
      );
      const pending = failure(
        handler(undefined, {
          awsRequestId: "run-1",
          functionVersion: "$LATEST",
          getRemainingTimeInMillis: () => 2_000,
        }),
      );
      await vi.advanceTimersByTimeAsync(1_500);
      const err = await pending;

      expect(err.message).toBe('Schedule "tidy" failed');

      const failed = capturedRecords().filter((record) => record.level === 50);

      expect(failed).toHaveLength(1);
      expect(failed[0]).toMatchObject({
        msg: "Schedule run ran out of time",
        telemetry: {
          event: "gateway_schedule_timed_out",
          details: { durationMs: expect.any(Number) as unknown },
        },
      });
    });

    it("logs a GatewayError's message, and throws a fixed error of its own", async () => {
      const err = await failure(
        createScheduleHandler(
          noAccess(() =>
            Promise.reject(
              new GatewayError(
                "UPSTREAM_REJECTED",
                "DVLA refused the password",
              ),
            ),
          ),
          ENV,
        )(undefined, INVOCATION),
      );

      expect(err.message).toBe('Schedule "tidy" failed');
      expect(err.cause).toBeUndefined();
      const failed = capturedRecords().filter((record) => record.level === 50);
      expect(failed).toHaveLength(1);
      expect(failed[0]).toMatchObject({
        msg: "DVLA refused the password",
        schedule: "tidy",
        lambdaRequestId: "run-1",
        telemetry: {
          event: "gateway_schedule_failed",
          details: {
            durationMs: expect.any(Number) as unknown,
            code: "UPSTREAM_REJECTED",
          },
        },
      });
    });

    it("logs any other error as its locations, never its message, and never throws it", async () => {
      const original = new Error("SYNTHETIC_PASSWORD");
      const err = await failure(
        createScheduleHandler(
          noAccess(() => Promise.reject(original)),
          ENV,
        )(undefined, INVOCATION),
      );

      expect(err).not.toBe(original);
      expect(err.message).not.toContain("SYNTHETIC");
      expect(err.stack).not.toContain("SYNTHETIC");
      expect(capturedOutput()).not.toContain("SYNTHETIC");
      const failed = capturedRecords().filter((record) => record.level === 50);
      expect(failed).toHaveLength(1);
      expect(failed[0]).toMatchObject({
        msg: "Schedule run failed",
        telemetry: {
          event: "gateway_schedule_failed",
          details: {
            durationMs: expect.any(Number) as unknown,
            frames: expect.any(Array) as unknown,
          },
        },
      });
    });

    it("treats a GatewayError with a code that isn't one as any other error", async () => {
      await failure(
        createScheduleHandler(
          noAccess(() =>
            Promise.reject(new GatewayError("SYNTHETIC" as never, "SYNTHETIC")),
          ),
          ENV,
        )(undefined, INVOCATION),
      );
      expect(capturedOutput()).not.toContain("SYNTHETIC");
    });

    it("logs none of the secret it reads", async () => {
      secretStore({ password: "SYNTHETIC_PASSWORD" });
      const config = gateway({
        secret: "read",
        run: async (ctx) => {
          await ctx.secret.read();
          ctx.log.info("Read the secret");
        },
      });
      await createScheduleHandler(config, ENV)(undefined, INVOCATION);
      expect(capturedOutput()).toContain("Read the secret");
      expect(capturedOutput()).not.toContain("SYNTHETIC");
    });
  });
});
