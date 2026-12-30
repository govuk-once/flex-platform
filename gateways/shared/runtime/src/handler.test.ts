import type { DriverDefinition, GatewayConfig } from "@repo/gateway-config";
import { defineGateway } from "@repo/gateway-config";
import type {
  DriverContext,
  EnvelopeInbound,
  SecureClaim,
  Validator,
} from "@repo/gateway-core";
import {
  afterEach,
  assert,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { cacheLoadTimer } from "./cache-timing.ts";
import {
  createCallerTokenKeys,
  createCallerTokenVerifier,
} from "./caller-token.ts";
import { GatewayError } from "./errors.ts";
import type { AnyOperations, HandlerDeps } from "./handler.ts";
import { createHandler as createGatewayHandler } from "./handler.ts";
import { createLogger } from "./logging.ts";

// -- Helpers ------------------------------------------------------------------

type AnyGatewayConfig = GatewayConfig<DriverDefinition, AnyOperations>;

// The verifier's own tests cover tokens. Here a token is `pairwiseId:<id>`, verified as that
// user, or `forged`, refused as a token that fails its checks.
const VALID_SECURE = { token: "pairwiseId:user-me" };

const stubVerifyCallerToken: HandlerDeps["verifyCallerToken"] = (token) => {
  if (token === undefined) {
    return Promise.reject(
      new GatewayError("UNAUTHENTICATED", "The call carries no caller token"),
    );
  }
  if (!token.startsWith("pairwiseId:")) {
    return Promise.reject(
      new GatewayError(
        "SECURE_SIGNATURE_INVALID",
        "Caller token refused: signature",
      ),
    );
  }
  return Promise.resolve({
    claims: {
      pairwiseId: token.slice("pairwiseId:".length),
      service: "app",
      pushId: "push-me",
    },
    tokenId: "request-1",
    domain: "domain-a",
    mockGateways: [],
    mockAnswers: {},
  });
};

const alwaysValid: Validator = Object.assign(
  (_data: unknown): _data is unknown => true,
  { errors: null },
);

const alwaysInvalid: Validator = Object.assign(
  (_data: unknown): _data is never => false,
  {
    errors: [
      {
        instancePath: "/bad",
        schemaPath: "#/bad",
        message: "always fails",
      },
    ],
  },
);

// What a schema with asynchronous validation compiles to: it answers with a promise, which is
// truthy whatever it settles to. No Validator is typed that way, so the cast is the point.
const answersLater = Object.assign(() => Promise.resolve(true), {
  errors: null,
}) as unknown as Validator;

const stubExecute: HandlerDeps["execute"] = () =>
  Promise.resolve({ outcome: "success", data: { id: "123" } });

// Tests supply execute through the handler's deps; the driver's own factory is never called.
const stubDriver: DriverDefinition = {
  type: "stub",
  createExecutor: () =>
    Promise.reject(new Error("stub driver has no executor")),
  deriveSchemasModule: "file:///stub-driver/derive.ts",
};

function testConfig(
  overrides: Partial<{
    operations: Record<
      string,
      {
        description?: string;
        log?: { input?: string[]; output?: string[] };
        secure?: Record<string, SecureClaim>;
      }
    >;
    policy: { upstreamTimeout: string };
  }> = {},
): AnyGatewayConfig {
  return defineGateway({
    id: "test-gw",
    driver: stubDriver,
    operations: overrides.operations ?? {
      ping: { description: "Test operation" },
    },
    ...(overrides.policy ? { policy: overrides.policy } : {}),
  });
}

const NO_DEADLINE = { remainingMs: () => Infinity };

const LAMBDA_IDS = {
  lambdaRequestId: "lambda-request-1",
  functionVersion: "7",
};

// Binds one invocation's deadline so the tests below call handlers with the event alone.
function createHandler(
  config: AnyGatewayConfig,
  deps: HandlerDeps,
  deadline = NO_DEADLINE,
) {
  const handle = createGatewayHandler(config, deps);
  return (event: unknown) => handle(event, { deadline, ...LAMBDA_IDS });
}

function testDeps(overrides: Partial<HandlerDeps> = {}): HandlerDeps {
  return {
    validators: {
      ping: { input: alwaysValid, outcomes: { success: alwaysValid } },
    },
    execute: stubExecute,
    verifyCallerToken: stubVerifyCallerToken,
    logger: createLogger("test-gw", "development"),
    ...overrides,
  };
}

function envelope(
  overrides: Partial<
    Pick<EnvelopeInbound, "operation" | "input" | "secure">
  > = {},
) {
  return {
    operation: "ping",
    input: {},
    secure: VALID_SECURE,
    ...overrides,
  };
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

// The line for a reported value the runtime left out: its name and why, and never the value.
function leftOutLine(name: string, reason: unknown): unknown {
  return expect.objectContaining({
    level: 40,
    msg: "Reported metadata left out",
    telemetry: { event: "gateway_meta_left_out", details: { name, reason } },
  });
}

// -- Tests --------------------------------------------------------------------

describe("createHandler", () => {
  describe("happy path", () => {
    it("returns success envelope for valid input", async () => {
      const handler = createHandler(testConfig(), testDeps());
      const resp = await handler(envelope({ input: { msg: "hello" } }));

      assert.isTrue(resp.ok);
      expect(resp.outcome).toBe("success");
      expect(resp.data).toEqual({ id: "123" });
    });
  });

  describe("step 3: route on operation", () => {
    it("returns OPERATION_NOT_FOUND for unknown operation", async () => {
      const handler = createHandler(testConfig(), testDeps());
      const resp = await handler(envelope({ operation: "unknown" }));

      assert.isFalse(resp.ok);
      expect(resp.error.code).toBe("OPERATION_NOT_FOUND");
    });

    it("keeps the name it did not recognise out of the message", async () => {
      const handler = createHandler(testConfig(), testDeps());

      await handler(envelope({ operation: "SYNTHETIC-PRIVATE-VALUE" }));

      expect(capturedOutput()).not.toContain("SYNTHETIC-PRIVATE-VALUE");
    });
  });

  describe("step 5: validate input", () => {
    it("returns INVALID_INPUT when validation fails", async () => {
      const handler = createHandler(
        testConfig(),
        testDeps({
          validators: {
            ping: {
              input: alwaysInvalid,
              outcomes: { success: alwaysValid },
            },
          },
        }),
      );
      const resp = await handler(envelope({ input: { bad: true } }));

      assert.isFalse(resp.ok);
      expect(resp.error.code).toBe("INVALID_INPUT");
      expect(capturedOutput()).toContain("always fails");
      expect(capturedOutput()).toContain("#/bad");
    });

    it("logs where the schema rejected the input, never a path into it", async () => {
      // A dictionary schema takes an instance path's segments from the caller's own keys, and
      // this message is logged whatever `log.input` selects.
      const dictionaryFailure: Validator = Object.assign(
        (_data: unknown): _data is never => false,
        {
          errors: [
            {
              instancePath: "/national-insurance-number",
              schemaPath: "#/additionalProperties/type",
              message: "must be string",
            },
          ],
        },
      );
      const handler = createHandler(
        testConfig(),
        testDeps({
          validators: {
            ping: {
              input: dictionaryFailure,
              outcomes: { success: alwaysValid },
            },
          },
        }),
      );

      const resp = await handler(
        envelope({ input: { "national-insurance-number": 1 } }),
      );

      expect(resp).toEqual({ ok: false, error: { code: "INVALID_INPUT" } });
      expect(capturedOutput()).toContain("#/additionalProperties/type");
      expect(capturedOutput()).toContain("must be string");
      expect(capturedOutput()).not.toContain("national-insurance-number");
    });

    // A validator that rejects with the given findings, as a generated one leaves on `errors`.
    const rejectingWith = (errors: Validator["errors"]): Validator =>
      Object.assign((_data: unknown): _data is never => false, { errors });

    const reject = async (input: Validator) => {
      const handler = createHandler(
        testConfig(),
        testDeps({
          validators: { ping: { input, outcomes: { success: alwaysValid } } },
        }),
      );
      return handler(envelope({ input: { bad: true } }));
    };

    it("falls back to the schema root and the keyword when a finding gives neither", async () => {
      // A hand-written validator in the shared convention need not fill either field.
      // No schema path and no message: the keyword said nothing either.
      const resp = await reject(
        rejectingWith([{ instancePath: "/bad", schemaPath: "" }]),
      );

      expect(resp).toEqual({ ok: false, error: { code: "INVALID_INPUT" } });
      expect(capturedOutput()).toContain("#: invalid");
      expect(capturedOutput()).not.toContain("/bad");
    });

    it.each([
      ["null findings", null],
      ["no findings at all", undefined],
      ["an empty list of findings", []],
    ])(
      "reports a validator that rejects with %s",
      async (_case, errors: Validator["errors"]) => {
        const resp = await reject(rejectingWith(errors));

        expect(resp).toEqual({ ok: false, error: { code: "INVALID_INPUT" } });
        expect(capturedOutput()).toContain("Validation failed");
      },
    );

    it("joins every finding a validator reports", async () => {
      await reject(
        rejectingWith([
          {
            instancePath: "/a",
            schemaPath: "#/properties/a/type",
            message: "must be string",
          },
          {
            instancePath: "/b",
            schemaPath: "#/required",
            message: "must have required property 'b'",
          },
        ]),
      );

      expect(capturedOutput()).toContain(
        "#/properties/a/type: must be string; #/required: must have required property 'b'",
      );
    });

    it("does not call execute when input is invalid", async () => {
      const execute = vi.fn(stubExecute);
      const handler = createHandler(
        testConfig(),
        testDeps({
          validators: {
            ping: {
              input: alwaysInvalid,
              outcomes: { success: alwaysValid },
            },
          },
          execute,
        }),
      );

      await handler(envelope());
      expect(execute).not.toHaveBeenCalled();
    });

    it("refuses an input its validator answered with a promise, without calling execute", async () => {
      const execute = vi.fn(stubExecute);
      const handler = createHandler(
        testConfig(),
        testDeps({
          validators: {
            ping: {
              input: answersLater,
              outcomes: { success: alwaysValid },
            },
          },
          execute,
        }),
      );
      const resp = await handler(envelope());

      assert.isFalse(resp.ok);
      expect(resp.error.code).toBe("INVALID_INPUT");
      expect(execute).not.toHaveBeenCalled();
    });
  });

  describe("step 2: verify the caller token", () => {
    it("refuses a call without a token as UNAUTHENTICATED, doing nothing for it", async () => {
      const execute = vi.fn(stubExecute);
      const handler = createHandler(testConfig(), testDeps({ execute }));
      expect(await handler({ operation: "ping", input: {} })).toEqual({
        ok: false,
        error: { code: "UNAUTHENTICATED" },
      });
      expect(await handler(envelope({ secure: {} as never }))).toEqual({
        ok: false,
        error: { code: "UNAUTHENTICATED" },
      });
      expect(execute).not.toHaveBeenCalled();
    });

    it("refuses a token that fails its checks as SECURE_SIGNATURE_INVALID", async () => {
      const execute = vi.fn(stubExecute);
      const handler = createHandler(testConfig(), testDeps({ execute }));

      expect(await handler(envelope({ secure: { token: "forged" } }))).toEqual({
        ok: false,
        error: { code: "SECURE_SIGNATURE_INVALID" },
      });
      expect(execute).not.toHaveBeenCalled();
      expect(capturedOutput()).toContain('"signal":"trust"');
    });

    it("verifies before routing, so a caller without a token learns nothing of the operations", async () => {
      const handler = createHandler(testConfig(), testDeps());
      expect(await handler({ operation: "nope", input: {} })).toEqual({
        ok: false,
        error: { code: "UNAUTHENTICATED" },
      });
    });

    it("refuses a token that isn't a string as invalid input", async () => {
      const handler = createHandler(testConfig(), testDeps());
      expect(
        await handler(envelope({ secure: { token: 7 } as never })),
      ).toEqual({ ok: false, error: { code: "INVALID_INPUT" } });
    });

    it("logs a read of the caller token's keys that fails as its own line, with AWS's name for the error and no message", async () => {
      const denied = new Error("SYNTHETIC store error");
      denied.name = "AccessDeniedException";
      const handler = createHandler(
        testConfig(),
        testDeps({
          verifyCallerToken: createCallerTokenVerifier({
            audience: "flex:sandbox:gateways",
            keys: createCallerTokenKeys({ read: () => Promise.reject(denied) }),
          }),
        }),
      );
      // Enough of a token to ask for a key: a header that names one, and a signature's length.
      const header = Buffer.from(
        JSON.stringify({ alg: "EdDSA", kid: "20261106T120000Z" }),
      ).toString("base64url");
      const signature = Buffer.alloc(64).toString("base64url");

      expect(
        await handler(
          envelope({ secure: { token: `${header}.e30.${signature}` } }),
        ),
      ).toEqual({ ok: false, error: { code: "INTERNAL" } });

      const [read, call] = capturedRecords();
      expect(read).toEqual({
        level: 40,
        time: expect.any(Number) as unknown,
        pid: expect.any(Number) as unknown,
        hostname: expect.any(String) as unknown,
        name: "test-gw",
        gateway: "test-gw",
        environment: "development",
        ...LAMBDA_IDS,
        telemetry: {
          event: "gateway_cache_loaded",
          details: {
            cache: "caller_token_keys",
            refresh: false,
            durationMs: expect.any(Number) as unknown,
            reason: "AccessDeniedException",
          },
        },
        msg: "The caller token's keys could not be read",
      });
      expect(call).toMatchObject({
        telemetry: { details: { code: "INTERNAL" } },
      });
      expect(capturedOutput()).not.toContain("SYNTHETIC");
    });

    it("logs the verified token's ID on every line after it, and never the token or its claims", async () => {
      const handler = createHandler(testConfig(), testDeps());
      await handler(
        envelope({ secure: { token: "pairwiseId:SYNTHETIC_USER" } }),
      );

      const [line] = capturedRecords();
      expect(line).toMatchObject({ frontdoorRequestId: "request-1" });
      expect(capturedOutput()).not.toContain("SYNTHETIC_USER");
    });
  });

  describe("step 4: fill secure bindings", () => {
    const bound = () =>
      testConfig({
        operations: { ping: { secure: { userId: "pairwiseId" } } },
      });

    it("sets a bound field from the token's claim, and runs the call with it", async () => {
      const execute = vi.fn(stubExecute);
      const handler = createHandler(bound(), testDeps({ execute }));
      const resp = await handler(envelope({ input: { other: 1 } }));

      expect(resp.ok).toBe(true);
      expect(execute).toHaveBeenCalledWith(
        expect.anything(),
        "ping",
        { other: 1, userId: "user-me" },
        {},
      );
    });

    it("validates the input with the bound field set", async () => {
      const validated: unknown[] = [];
      const input: Validator = Object.assign(
        (data: unknown): data is unknown => {
          validated.push(data);
          return true;
        },
        { errors: null },
      );
      const handler = createHandler(
        bound(),
        testDeps({
          validators: { ping: { input, outcomes: { success: alwaysValid } } },
        }),
      );
      await handler(envelope({ input: {} }));

      expect(validated).toEqual([{ userId: "user-me" }]);
    });

    it("refuses a bound field the caller sent as INVALID_INPUT, without calling execute", async () => {
      const execute = vi.fn(stubExecute);
      const handler = createHandler(bound(), testDeps({ execute }));
      const resp = await handler(envelope({ input: { userId: "user-me" } }));

      assert.isFalse(resp.ok);
      expect(resp.error.code).toBe("INVALID_INPUT");
      expect(execute).not.toHaveBeenCalled();
      expect(capturedRecords()[0]).toMatchObject({
        msg: 'Input "userId" is set from claim "pairwiseId" by the gateway, and was sent',
      });
    });

    it("fails cold start on a malformed binding path", () => {
      expect(() =>
        createHandler(
          testConfig({
            operations: { ping: { secure: { "a..b": "pairwiseId" } } },
          }),
          testDeps(),
        ),
      ).toThrow(/Invalid field path/);
    });

    it("fails cold start on a binding to a field no schema can declare", () => {
      expect(() =>
        createHandler(
          testConfig({
            operations: {
              ping: { secure: { "payload.__proto__": "pairwiseId" } },
            },
          }),
          testDeps(),
        ),
      ).toThrow(/must not name "__proto__"/);
    });

    it("fails cold start on a binding to a claim no token carries", () => {
      expect(() =>
        createHandler(
          testConfig({
            operations: { ping: { secure: { userId: "sub" as SecureClaim } } },
          }),
          testDeps(),
        ),
      ).toThrow(/must name a caller token claim: pairwiseId/);
    });
  });

  describe("step 6: derive deadline", () => {
    // The budget is what the clock is moved through, so each case says how long the upstream
    // call takes and nothing waits for it.
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    const runsFor =
      (ms: number): HandlerDeps["execute"] =>
      async (ctx) => {
        await ctx.upstream(
          () =>
            new Promise((resolve) => {
              setTimeout(resolve, ms);
            }),
        );
        return { outcome: "success", data: {} };
      };

    const TIMED_OUT = { ok: false, error: { code: "UPSTREAM_TIMEOUT" } };
    const SUCCEEDED = { ok: true, outcome: "success" };

    // 600ms of the invocation's time less the 500ms margin leaves a 100ms budget. Were the
    // margin dropped, the 550ms call would sit inside the invocation's own time and succeed.
    it.each([
      ["spends part of the budget", 50, SUCCEEDED],
      ["outlasts it", 550, TIMED_OUT],
    ])(
      "bounds a call that %s by the remaining time less the safety margin",
      async (_label, upstreamMs, expected) => {
        const handler = createHandler(
          testConfig(),
          testDeps({ execute: runsFor(upstreamMs) }),
          { remainingMs: () => 600 },
        );

        const response = handler(envelope());
        await vi.advanceTimersByTimeAsync(upstreamMs);

        await expect(response).resolves.toMatchObject(expected);
      },
    );

    it("takes the deadline from each invocation, not from construction", async () => {
      const attempt = vi.fn(() => Promise.resolve(undefined));
      const handle = createGatewayHandler(
        testConfig(),
        testDeps({
          execute: async (ctx) => {
            await ctx.upstream(attempt);
            return { outcome: "success", data: {} };
          },
        }),
      );

      // Less time left than the margin reserves, so this invocation has no budget at all and
      // never reaches the upstream; the next one, on the same handler, has the whole of it.
      const exhausted = await handle(envelope(), {
        deadline: { remainingMs: () => 100 },
        ...LAMBDA_IDS,
      });
      const roomy = await handle(envelope(), {
        deadline: { remainingMs: () => 10_000 },
        ...LAMBDA_IDS,
      });

      assert.isFalse(exhausted.ok);
      expect(exhausted.error.code).toBe("UPSTREAM_TIMEOUT");
      expect(roomy.ok).toBe(true);
      expect(attempt).toHaveBeenCalledOnce();
    });

    // An invocation that leaves the call unbounded: what stops it is the configured policy,
    // and a call inside that timeout still returns.
    it.each([
      ["spends part of the policy timeout", 40, SUCCEEDED],
      ["outlasts it", 5_000, TIMED_OUT],
    ])(
      "bounds a call that %s when the deadline does not constrain it",
      async (_label, upstreamMs, expected) => {
        const handler = createHandler(
          testConfig({ policy: { upstreamTimeout: "50ms" } }),
          testDeps({ execute: runsFor(upstreamMs) }),
        );

        const response = handler(envelope());
        await vi.advanceTimersByTimeAsync(upstreamMs);

        await expect(response).resolves.toMatchObject(expected);
      },
    );
  });

  describe("step 7: run pipeline", () => {
    it("passes a working DriverContext to execute", async () => {
      const execute: HandlerDeps["execute"] = vi.fn(
        async (ctx: DriverContext) => {
          const result = await ctx.upstream((_signal) =>
            Promise.resolve({
              outcome: "created" as const,
              data: { id: "456" },
            }),
          );
          return result;
        },
      );
      const handler = createHandler(
        testConfig(),
        testDeps({
          validators: {
            ping: {
              input: alwaysValid,
              outcomes: { created: alwaysValid },
            },
          },
          execute,
        }),
      );

      const resp = await handler(envelope());
      assert.isTrue(resp.ok);
      expect(resp.data).toEqual({ id: "456" });
      expect(execute).toHaveBeenCalledOnce();
      const [call] = vi.mocked(execute).mock.calls;
      assert(call);
      const [ctx, operation, input] = call;
      expect(ctx).toHaveProperty("upstream");
      expect(ctx.caller).toEqual({
        pairwiseId: "user-me",
        service: "app",
        pushId: "push-me",
      });
      expect(operation).toBe("ping");
      expect(input).toEqual({});
    });

    it("passes correct operation and input to execute", async () => {
      const execute = vi.fn(stubExecute);
      const handler = createHandler(testConfig(), testDeps({ execute }));

      await handler(envelope({ input: { key: "value" } }));
      expect(execute).toHaveBeenCalledOnce();
      const [call] = vi.mocked(execute).mock.calls;
      assert(call);
      const [, operation, input] = call;
      expect(operation).toBe("ping");
      expect(input).toEqual({ key: "value" });
    });
  });

  describe("step 8: validate outcome", () => {
    it("returns UPSTREAM_CONTRACT_VIOLATION for unknown outcome name", async () => {
      const handler = createHandler(
        testConfig(),
        testDeps({
          execute: () => Promise.resolve({ outcome: "nonexistent", data: {} }),
        }),
      );
      const resp = await handler(envelope());

      assert.isFalse(resp.ok);
      expect(resp.error.code).toBe("UPSTREAM_CONTRACT_VIOLATION");
      expect(capturedRecords().at(-1)).toMatchObject({
        operation: "ping",
        msg: 'Unknown outcome for operation "ping"',
      });
      expect(capturedOutput()).not.toContain("nonexistent");
    });

    it("returns UPSTREAM_CONTRACT_VIOLATION when outcome data fails validation", async () => {
      const handler = createHandler(
        testConfig(),
        testDeps({
          validators: {
            ping: {
              input: alwaysValid,
              outcomes: { success: alwaysInvalid },
            },
          },
        }),
      );
      const resp = await handler(envelope());

      assert.isFalse(resp.ok);
      expect(resp.error.code).toBe("UPSTREAM_CONTRACT_VIOLATION");
    });

    it("logs where an outcome failed its schema, never where in the data or the value", async () => {
      const refusesValue: Validator = Object.assign(
        (_data: unknown): _data is never => false,
        {
          errors: [
            {
              instancePath: "/SYNTHETIC_KEY",
              schemaPath: "#/additionalProperties/type",
              message: "must be string",
            },
          ],
        },
      );
      const handler = createHandler(
        testConfig(),
        testDeps({
          validators: {
            ping: { input: alwaysValid, outcomes: { success: refusesValue } },
          },
          execute: () =>
            Promise.resolve({
              outcome: "success",
              data: { SYNTHETIC_KEY: ["SYNTHETIC_VALUE"] },
            }),
        }),
      );
      await handler(envelope());

      expect(capturedRecords().at(-1)).toMatchObject({
        msg: 'Outcome "success" data failed validation for operation "ping": #/additionalProperties/type: must be string',
      });
      expect(capturedOutput()).not.toContain("SYNTHETIC");
    });

    it.each([
      '{ "__proto__": { "SYNTHETIC": true } }',
      '{ "items": [{ "a": { "__proto__": "SYNTHETIC" } }] }',
    ])(
      "returns UPSTREAM_CONTRACT_VIOLATION when valid data holds __proto__: %s",
      async (json) => {
        const handler = createHandler(
          testConfig(),
          testDeps({
            execute: () =>
              Promise.resolve({
                outcome: "success",
                data: JSON.parse(json) as unknown,
              }),
          }),
        );
        const resp = await handler(envelope());

        expect(resp).toEqual({
          ok: false,
          error: { code: "UPSTREAM_CONTRACT_VIOLATION" },
        });
        expect(capturedRecords().at(-1)).toMatchObject({
          msg: 'Outcome "success" data holds a field named "__proto__" for operation "ping"',
        });
        expect(capturedOutput()).not.toContain("SYNTHETIC");
      },
    );

    it("returns UPSTREAM_CONTRACT_VIOLATION when the outcome's validator answered with a promise", async () => {
      const handler = createHandler(
        testConfig(),
        testDeps({
          validators: {
            ping: {
              input: alwaysValid,
              outcomes: { success: answersLater },
            },
          },
        }),
      );
      const resp = await handler(envelope());

      assert.isFalse(resp.ok);
      expect(resp.error.code).toBe("UPSTREAM_CONTRACT_VIOLATION");
    });
  });

  describe("step 9: record health", () => {
    it("records upstream_success signal on success", async () => {
      const handler = createHandler(testConfig(), testDeps());
      await handler(envelope());

      const output = capturedOutput();
      expect(output).toContain('"signal":"upstream_success"');
    });

    it("records upstream_failure signal on UPSTREAM_TIMEOUT", async () => {
      const handler = createHandler(
        testConfig(),
        testDeps({
          execute: () =>
            Promise.reject(new GatewayError("UPSTREAM_TIMEOUT", "timed out")),
        }),
      );
      await handler(envelope());

      const output = capturedOutput();
      expect(output).toContain('"signal":"upstream_failure"');
    });

    it("records upstream_success signal for NOT_FOUND", async () => {
      const handler = createHandler(
        testConfig(),
        testDeps({
          execute: () =>
            Promise.reject(new GatewayError("NOT_FOUND", "not found")),
        }),
      );
      await handler(envelope());

      const output = capturedOutput();
      expect(output).toContain('"signal":"upstream_success"');
    });

    it("records none signal for OPERATION_NOT_FOUND", async () => {
      const handler = createHandler(testConfig(), testDeps());
      await handler(envelope({ operation: "nonexistent" }));

      const output = capturedOutput();
      expect(output).toContain('"signal":"none"');
    });

    it("records unhandled signal for unknown errors", async () => {
      const handler = createHandler(
        testConfig(),
        testDeps({
          execute: () => Promise.reject(new Error("boom")),
        }),
      );
      await handler(envelope());

      const output = capturedOutput();
      expect(output).toContain('"signal":"unhandled"');
    });
  });

  describe("uncaught errors", () => {
    it("wraps non-GatewayError as INTERNAL", async () => {
      const handler = createHandler(
        testConfig(),
        testDeps({
          execute: () => Promise.reject(new Error("something broke")),
        }),
      );
      const resp = await handler(envelope());

      assert.isFalse(resp.ok);
      expect(resp.error.code).toBe("INTERNAL");
      expect(resp.error).toEqual({ code: "INTERNAL" });
    });

    it("wraps GatewayError thrown by execute", async () => {
      const handler = createHandler(
        testConfig(),
        testDeps({
          execute: () =>
            Promise.reject(new GatewayError("UPSTREAM_TIMEOUT", "timed out")),
        }),
      );
      const resp = await handler(envelope());

      assert.isFalse(resp.ok);
      expect(resp.error.code).toBe("UPSTREAM_TIMEOUT");
      expect(resp.error).toEqual({ code: "UPSTREAM_TIMEOUT" });
      expect(capturedOutput()).toContain("timed out");
    });

    // Only untyped code can raise one. "toString" is there on every object, so a lookup that
    // found inherited members would take it for a code and return it to the caller.
    it.each(["UPSTREAM_BUSY", "toString"])(
      "treats a GatewayError whose code is %s, not an error code, as any other error",
      async (code) => {
        const handler = createHandler(
          testConfig(),
          testDeps({
            execute: () =>
              Promise.reject(
                new GatewayError(code as never, "nino QQ123456C rejected"),
              ),
          }),
        );
        const resp = await handler(envelope());

        assert.isFalse(resp.ok);
        expect(resp.error).toEqual({ code: "INTERNAL" });
        expect(capturedRecords().at(-1)).toMatchObject({
          msg: "Unhandled error in dispatcher",
          telemetry: {
            event: "gateway_call_failed",
            details: { signal: "unhandled" },
          },
        });
        expect(capturedOutput()).not.toContain("QQ123456C");
      },
    );

    it("answers with a GatewayError's code even when logging it fails", async () => {
      const handler = createHandler(
        testConfig(),
        testDeps({
          execute: () =>
            Promise.reject(new GatewayError("UPSTREAM_TIMEOUT", "timed out")),
        }),
      );
      vi.spyOn(process.stdout, "write").mockImplementation(() => {
        throw new Error("stdout is closed");
      });

      await expect(handler(envelope())).resolves.toEqual({
        ok: false,
        error: { code: "UPSTREAM_TIMEOUT" },
      });
    });
  });

  describe("error envelopes carry the code only", () => {
    // A message on the wire would be an unbounded free-text channel out of the trust boundary.
    it.each([
      [
        "a GatewayError from execute",
        () =>
          Promise.reject(
            new GatewayError("UPSTREAM_REJECTED", "nino QQ123456C rejected"),
          ),
      ],
      [
        "an unhandled error",
        () => Promise.reject(new Error("nino QQ123456C blew up")),
      ],
    ])("returns only { code } for %s", async (_label, execute) => {
      const handler = createHandler(testConfig(), testDeps({ execute }));
      const resp = await handler(envelope());

      assert.isFalse(resp.ok);
      expect(Object.keys(resp.error)).toEqual(["code"]);
      expect(JSON.stringify(resp)).not.toContain("QQ123456C");
    });

    it("keeps the detail in the log", async () => {
      const handler = createHandler(
        testConfig(),
        testDeps({
          execute: () =>
            Promise.reject(
              new GatewayError("UPSTREAM_REJECTED", "detail here"),
            ),
        }),
      );
      await handler(envelope());

      expect(capturedOutput()).toContain("detail here");
    });
  });

  describe("config validation at init", () => {
    it("throws on empty operations", () => {
      expect(() =>
        createHandler(
          defineGateway({
            id: "empty",
            driver: stubDriver,
            operations: {},
          }),
          testDeps(),
        ),
      ).toThrow("at least one operation");
    });

    it("throws on missing validators for an operation", () => {
      expect(() =>
        createHandler(testConfig(), testDeps({ validators: {} })),
      ).toThrow('Missing validators for operation "ping"');
    });

    it.each(["execute", "verifyCallerToken"] as const)(
      "throws when %s is not a function",
      (name) => {
        // Not reachable from typed code; the generated entry point is JavaScript.
        const deps = { ...testDeps(), [name]: undefined };

        expect(() =>
          createHandler(testConfig(), deps as unknown as HandlerDeps),
        ).toThrow(`Gateway handler has no ${name} function`);
      },
    );

    it("throws without a logger", () => {
      const deps = { ...testDeps(), logger: undefined };

      expect(() =>
        createHandler(testConfig(), deps as unknown as HandlerDeps),
      ).toThrow("Gateway handler has no logger");
    });

    it("throws on an empty gateway id", () => {
      expect(() =>
        createHandler({ ...testConfig(), id: "" }, testDeps()),
      ).toThrow("non-empty string id");
    });

    it("throws on an operation the configuration names but does not define", () => {
      // Not reachable from a typed configuration; the guard is for a JavaScript caller.
      const config = testConfig();
      const operations = { ...config.operations, pong: undefined };

      expect(() =>
        createHandler(
          { ...config, operations } as unknown as AnyGatewayConfig,
          testDeps({
            validators: {
              ping: { input: alwaysValid, outcomes: { success: alwaysValid } },
              pong: { input: alwaysValid, outcomes: { success: alwaysValid } },
            },
          }),
        ),
      ).toThrow('Operation "pong" missing from config');
    });

    it("throws when an operation's input validator is not a function", () => {
      expect(() =>
        createHandler(
          testConfig(),
          testDeps({
            validators: {
              ping: {
                input: undefined as unknown as Validator,
                outcomes: { success: alwaysValid },
              },
            },
          }),
        ),
      ).toThrow('Missing input validator for operation "ping"');
    });

    it("throws on missing outcome validators", () => {
      expect(() =>
        createHandler(
          testConfig(),
          testDeps({
            validators: {
              ping: { input: alwaysValid, outcomes: {} },
            },
          }),
        ),
      ).toThrow("at least one outcome validator");
    });
  });

  describe("logging the operation a failed envelope carried", () => {
    it("names it when the envelope carried a configured operation", async () => {
      const handler = createHandler(
        testConfig(),
        testDeps({
          execute: vi
            .fn()
            .mockRejectedValue(
              new GatewayError("UPSTREAM_REJECTED", "upstream said no"),
            ),
        }),
      );

      await handler(envelope({ operation: "ping" }));

      expect(capturedOutput()).toContain('"operation":"ping"');
    });

    it("leaves it out when the envelope named no configured operation", async () => {
      // The name is the caller's own until it matches one of ours, so an unrecognised string
      // reaches no log: it carries whatever the caller chose to send.
      const handler = createHandler(testConfig(), testDeps());

      const resp = await handler(
        envelope({ operation: "SYNTHETIC-PRIVATE-VALUE" }),
      );

      expect(resp).toEqual({
        ok: false,
        error: { code: "OPERATION_NOT_FOUND" },
      });
      for (const record of capturedRecords()) {
        expect(record).not.toHaveProperty("operation");
      }
      expect(capturedOutput()).not.toContain("SYNTHETIC-PRIVATE-VALUE");
    });

    it("leaves it out when the envelope carried no operation at all", async () => {
      const handler = createHandler(testConfig(), testDeps());

      const resp = await handler("not an envelope");

      expect(resp).toEqual({ ok: false, error: { code: "INVALID_INPUT" } });
      for (const record of capturedRecords()) {
        expect(record).not.toHaveProperty("operation");
      }
    });

    it("leaves it out when the envelope carried something else", async () => {
      // Envelope parsing rejects it, and the error path reads the same field to log it.
      const handler = createHandler(testConfig(), testDeps());

      const resp = await handler({
        operation: 42,
        input: {},
        secure: VALID_SECURE,
      });

      expect(resp).toEqual({ ok: false, error: { code: "INVALID_INPUT" } });
      // The field is left out, rather than logged as something else: a substring check would
      // pass on "operation":"42" too.
      for (const record of capturedRecords()) {
        expect(record).not.toHaveProperty("operation");
      }
    });
  });

  describe("logging: default-deny", () => {
    it("logs only allowlisted input fields", async () => {
      const config = testConfig({
        operations: {
          ping: { log: { input: ["email"] } },
        },
      });
      const handler = createHandler(config, testDeps());

      await handler(
        envelope({
          input: { email: "visible@test.com", secret: "SUPER_SECRET" },
        }),
      );

      const output = capturedOutput();
      expect(output).toContain("visible@test.com");
      expect(output).not.toContain("SUPER_SECRET");
    });

    it("logs only allowlisted output fields", async () => {
      const config = testConfig({
        operations: {
          ping: { log: { output: ["id"] } },
        },
      });
      const handler = createHandler(
        config,
        testDeps({
          execute: () =>
            Promise.resolve({
              outcome: "success",
              data: { id: "pub-id", token: "SECRET_TOKEN" },
            }),
        }),
      );

      await handler(envelope());

      const output = capturedOutput();
      expect(output).toContain("pub-id");
      expect(output).not.toContain("SECRET_TOKEN");
    });

    it("logs no payload fields when log config is absent", async () => {
      const handler = createHandler(testConfig(), testDeps());

      await handler(envelope({ input: { secret: "INPUT_SECRET" } }));

      expect(capturedOutput()).not.toContain("INPUT_SECRET");
    });
  });

  describe("full dispatcher path", () => {
    it("envelope in → driver called via ctx.upstream with signal → validated outcome out", async () => {
      let receivedSignal: AbortSignal | undefined;
      let receivedOperation: string | undefined;
      let receivedInput: unknown;

      const execute: HandlerDeps["execute"] = async (ctx, operation, input) => {
        receivedOperation = operation;
        receivedInput = input;
        return ctx.upstream((signal) => {
          receivedSignal = signal;
          expect(signal).toBeInstanceOf(AbortSignal);
          expect(signal.aborted).toBe(false);
          return Promise.resolve({
            outcome: "success",
            data: { id: "full-path" },
          });
        });
      };

      const handler = createHandler(testConfig(), testDeps({ execute }));
      const resp = await handler(envelope({ input: { key: "value" } }));

      assert.isTrue(resp.ok);
      expect(resp.outcome).toBe("success");
      expect(resp.data).toEqual({ id: "full-path" });

      expect(receivedSignal).toBeInstanceOf(AbortSignal);
      expect(receivedOperation).toBe("ping");
      expect(receivedInput).toEqual({ key: "value" });
    });
  });
});

describe("createHandler, on what a driver logs", () => {
  it("writes a driver's line beside the operation it was called for", async () => {
    const handler = createHandler(
      testConfig(),
      testDeps({
        execute: (ctx) => {
          ctx.log.info("the upstream refused the credentials", {
            status: 401,
          });
          return Promise.resolve({ outcome: "success", data: {} });
        },
      }),
    );

    await handler(envelope());
    const line = capturedRecords().find(
      (record) => record.msg === "the upstream refused the credentials",
    );
    expect(line).toMatchObject({
      level: 30,
      operation: "ping",
      driver: { status: 401 },
    });
  });
});

describe("outcome lookup hardening", () => {
  it.each(["constructor", "__proto__", "toString", "hasOwnProperty"])(
    "rejects the undeclared outcome %j even though objects inherit it",
    async (outcome) => {
      const handler = createHandler(
        testConfig(),
        testDeps({
          execute: () => Promise.resolve({ outcome, data: "unvalidated" }),
        }),
      );
      const resp = await handler(envelope());
      expect(resp).toEqual({
        ok: false,
        error: { code: "UPSTREAM_CONTRACT_VIOLATION" },
      });
    },
  );

  it("rejects an outcome validator that is not a function at creation", () => {
    expect(() =>
      createHandler(
        testConfig(),
        testDeps({
          validators: {
            ping: {
              input: alwaysValid,
              outcomes: { success: "nope" as unknown as Validator },
            },
          },
        }),
      ),
    ).toThrow(
      'Outcome "success" of operation "ping" has no validator function',
    );
  });

  it("types validators by the configuration's operations", () => {
    const config = defineGateway({
      id: "typed",
      driver: stubDriver,
      operations: { ping: {}, pong: {} },
    });
    createGatewayHandler(config, {
      validators: {
        ping: { input: alwaysValid, outcomes: { success: alwaysValid } },
        pong: { input: alwaysValid, outcomes: { success: alwaysValid } },
      },
      execute: stubExecute,
      verifyCallerToken: stubVerifyCallerToken,
      logger: createLogger("typed"),
    });
    expect(() =>
      createGatewayHandler(config, {
        // @ts-expect-error pong has no validators
        validators: {
          ping: { input: alwaysValid, outcomes: { success: alwaysValid } },
        },
        execute: stubExecute,
        verifyCallerToken: stubVerifyCallerToken,
        logger: createLogger("typed"),
      }),
    ).toThrow(/Missing validators for operation "pong"/);
    createGatewayHandler(config, {
      validators: {
        ping: { input: alwaysValid, outcomes: { success: alwaysValid } },
        pong: { input: alwaysValid, outcomes: { success: alwaysValid } },
        // @ts-expect-error pang is not an operation
        pang: { input: alwaysValid, outcomes: { success: alwaysValid } },
      },
      execute: stubExecute,
      verifyCallerToken: stubVerifyCallerToken,
      logger: createLogger("typed"),
    });
  });
});

describe("unexpected error logging", () => {
  it("logs the source locations and the dispatcher step, never the message, name, properties or cause", async () => {
    const handler = createHandler(
      testConfig(),
      testDeps({
        execute: () => {
          throw Object.assign(
            new Error(
              "token=SYNTHETIC_MESSAGE\n    at SYNTHETIC_FRAME (/x.ts:1:1)",
            ),
            {
              name: "SYNTHETIC_NAME",
              request: { headers: { authorization: "SYNTHETIC_PROPERTY" } },
              cause: new Error("SYNTHETIC_CAUSE"),
            },
          );
        },
      }),
    );
    const resp = await handler(envelope());
    expect(resp).toEqual({ ok: false, error: { code: "INTERNAL" } });

    const logged = capturedOutput();
    expect(logged).toContain("Unhandled error in dispatcher");
    expect(logged).toContain('"frames":["at ');
    expect(logged).toContain("handler.test.ts");
    expect(logged).toContain('"step":"execute"');
    expect(logged).not.toMatch(/SYNTHETIC_/);
  });

  it("names the step that was running when validation code itself fails", async () => {
    const throwing: Validator = Object.assign(
      (_data: unknown): _data is never => {
        throw new RangeError("SYNTHETIC");
      },
      { errors: null },
    );
    const handler = createHandler(
      testConfig(),
      testDeps({
        validators: {
          ping: { input: alwaysValid, outcomes: { success: throwing } },
        },
      }),
    );
    await handler(envelope());
    const logged = capturedOutput();
    expect(logged).toContain('"frames":["at ');
    expect(logged).toContain('"step":"outcome"');
    expect(logged).not.toContain("SYNTHETIC");
  });

  it("returns the INTERNAL envelope even when the error's own properties throw", async () => {
    const hostile = new Error("x");
    Object.defineProperty(hostile, "name", {
      get() {
        throw new Error("SYNTHETIC_GETTER");
      },
    });
    Object.defineProperty(hostile, "stack", { value: 42 });
    const handler = createHandler(
      testConfig(),
      testDeps({
        execute: () => {
          throw hostile;
        },
      }),
    );
    await expect(handler(envelope())).resolves.toEqual({
      ok: false,
      error: { code: "INTERNAL" },
    });
    expect(capturedOutput()).not.toContain("SYNTHETIC");
  });

  it("still logs the step and returns INTERNAL when no location is available", async () => {
    const formatted = new Error("SYNTHETIC_MESSAGE");
    void formatted.stack;
    const handler = createHandler(
      testConfig(),
      testDeps({
        execute: () => {
          throw formatted;
        },
      }),
    );
    await expect(handler(envelope())).resolves.toEqual({
      ok: false,
      error: { code: "INTERNAL" },
    });
    const logged = capturedOutput();
    expect(logged).toContain('"frames":[]');
    expect(logged).toContain('"step":"execute"');
    expect(logged).not.toContain("SYNTHETIC");
  });

  it("keeps a GatewayError's message, which is written to be logged", async () => {
    const handler = createHandler(
      testConfig(),
      testDeps({
        execute: () => {
          throw new GatewayError("INTERNAL", "mapping bug: field x unmapped");
        },
      }),
    );
    await handler(envelope());
    expect(capturedOutput()).toContain("mapping bug: field x unmapped");
  });
});

describe("createHandler, on what a driver reports beside its result", () => {
  const isUuid: Validator = Object.assign(
    (data: unknown): data is string =>
      typeof data === "string" && /^[0-9a-f-]{36}$/.test(data),
    {
      errors: [
        {
          instancePath: "",
          schemaPath: "#/format",
          message: "must match format",
        },
      ],
    },
  );
  const REQUEST_ID = "dbcf549a-43db-4b95-aea8-1e6b792397bb";
  const meta = { upstreamRequestId: isUuid, remaining: alwaysValid };

  const reporting =
    (
      values: Record<string, unknown>,
      then: HandlerDeps["execute"] = stubExecute,
    ): HandlerDeps["execute"] =>
    (ctx, ...rest) => {
      for (const [name, value] of Object.entries(values)) ctx.meta(name, value);
      return then(ctx, ...rest);
    };

  it("returns and logs what the gateway declared, beside a success", async () => {
    const handler = createHandler(
      testConfig(),
      testDeps({
        meta,
        execute: reporting({ upstreamRequestId: REQUEST_ID, remaining: 41 }),
      }),
    );

    await expect(handler(envelope())).resolves.toEqual({
      ok: true,
      outcome: "success",
      data: { id: "123" },
      meta: { upstreamRequestId: REQUEST_ID, remaining: 41 },
    });
    expect(capturedRecords().at(-1)).toMatchObject({
      msg: "response",
      meta: { upstreamRequestId: REQUEST_ID, remaining: 41 },
    });
  });

  it("returns and logs it beside a failure, which is when a caller most needs it", async () => {
    const handler = createHandler(
      testConfig(),
      testDeps({
        meta,
        execute: reporting({ upstreamRequestId: REQUEST_ID }, () => {
          throw new GatewayError("UPSTREAM_ERROR", "Upstream returned 500");
        }),
      }),
    );

    await expect(handler(envelope())).resolves.toEqual({
      ok: false,
      error: { code: "UPSTREAM_ERROR" },
      meta: { upstreamRequestId: REQUEST_ID },
    });
    expect(capturedRecords().at(-1)).toMatchObject({
      meta: { upstreamRequestId: REQUEST_ID },
      telemetry: { details: { code: "UPSTREAM_ERROR" } },
    });
  });

  it("returns it beside a failure nothing declared, and beside a response its outcome failed", async () => {
    const unexpected = createHandler(
      testConfig(),
      testDeps({
        meta,
        execute: reporting({ upstreamRequestId: REQUEST_ID }, () => {
          throw new TypeError("SYNTHETIC");
        }),
      }),
    );
    await expect(unexpected(envelope())).resolves.toEqual({
      ok: false,
      error: { code: "INTERNAL" },
      meta: { upstreamRequestId: REQUEST_ID },
    });

    const violating = createHandler(
      testConfig(),
      testDeps({
        meta,
        validators: {
          ping: { input: alwaysValid, outcomes: { success: alwaysInvalid } },
        },
        execute: reporting({ upstreamRequestId: REQUEST_ID }),
      }),
    );
    await expect(violating(envelope())).resolves.toEqual({
      ok: false,
      error: { code: "UPSTREAM_CONTRACT_VIOLATION" },
      meta: { upstreamRequestId: REQUEST_ID },
    });
  });

  it("has no meta at all when nothing was reported, or the request never reached a driver", async () => {
    const handler = createHandler(testConfig(), testDeps({ meta }));

    expect(await handler(envelope())).not.toHaveProperty("meta");
    expect(await handler(envelope({ operation: "unknown" }))).toEqual({
      ok: false,
      error: { code: "OPERATION_NOT_FOUND" },
    });
  });

  it("carries nothing of one invocation into the next, on the one handler", async () => {
    let reports: string | undefined = REQUEST_ID;
    const handler = createHandler(
      testConfig(),
      testDeps({
        meta,
        execute: (ctx, ...rest) => {
          if (reports !== undefined) ctx.meta("upstreamRequestId", reports);
          return stubExecute(ctx, ...rest);
        },
      }),
    );

    await expect(handler(envelope())).resolves.toMatchObject({
      meta: { upstreamRequestId: REQUEST_ID },
    });
    reports = undefined;

    // The handler is compiled once and serves both, so anything holding what the first reported
    // would answer the second with it.
    expect(await handler(envelope())).not.toHaveProperty("meta");
    expect(capturedRecords().at(-1)).not.toHaveProperty("meta");
  });

  it("keeps two invocations apart while both are in flight", async () => {
    const OTHER_ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const handler = createHandler(
      testConfig(),
      testDeps({
        meta,
        execute: async (ctx, _operation, input) => {
          const { requestId } = input as { requestId: string };
          ctx.meta("upstreamRequestId", requestId);
          // The first reports and then waits here while the second runs to the end: what either
          // of them reported into something they share would leave with the other.
          if (requestId === REQUEST_ID) await held;
          return { outcome: "success", data: { id: "123" } };
        },
      }),
    );

    const first = handler(envelope({ input: { requestId: REQUEST_ID } }));
    const second = await handler(envelope({ input: { requestId: OTHER_ID } }));
    release();
    const completed = await first;

    const responded = (id: string) => ({
      ok: true,
      outcome: "success",
      data: { id: "123" },
      meta: { upstreamRequestId: id },
    });
    expect(second).toEqual(responded(OTHER_ID));
    expect(completed).toEqual(responded(REQUEST_ID));
    expect(
      capturedRecords().map((record) => (record as { meta?: unknown }).meta),
    ).toEqual([
      { upstreamRequestId: OTHER_ID },
      { upstreamRequestId: REQUEST_ID },
    ]);
  });

  it("leaves out a value its validator answered with a promise", async () => {
    const handler = createHandler(
      testConfig(),
      testDeps({
        meta: { upstreamRequestId: answersLater, remaining: alwaysValid },
        execute: reporting({ upstreamRequestId: REQUEST_ID, remaining: 7 }),
      }),
    );

    await expect(handler(envelope())).resolves.toMatchObject({
      meta: { remaining: 7 },
    });
    expect(capturedRecords()).toContainEqual(
      leftOutLine("upstreamRequestId", expect.any(String)),
    );
  });

  it("leaves out what the gateway did not declare, naming it and never its value", async () => {
    const handler = createHandler(
      testConfig(),
      testDeps({
        meta,
        execute: reporting({ sessionToken: "SYNTHETIC-SECRET", remaining: 7 }),
      }),
    );

    await expect(handler(envelope())).resolves.toMatchObject({
      meta: { remaining: 7 },
    });
    expect(capturedRecords()).toContainEqual(
      leftOutLine("sessionToken", "the gateway does not declare it"),
    );
    expect(capturedOutput()).not.toContain("SYNTHETIC-SECRET");
  });

  it("writes what it left out on the call's line, with the call's IDs", async () => {
    const handle = createGatewayHandler(
      testConfig(),
      testDeps({
        meta,
        execute: reporting({ upstreamRequestId: "not-a-uuid" }),
      }),
    );

    await handle(envelope(), {
      deadline: NO_DEADLINE,
      clientContext: {
        custom: {
          traceId: "1-6756f1a0-5d3a9c0e7b2f41d8a6c4e913",
          callId: "0d7e1c5a-3b8f-4e2a-9c61-f5a2d7b40e18",
        },
      },
      ...LAMBDA_IDS,
    });

    expect(capturedRecords()).toContainEqual(
      expect.objectContaining({
        traceId: "1-6756f1a0-5d3a9c0e7b2f41d8a6c4e913",
        callId: "0d7e1c5a-3b8f-4e2a-9c61-f5a2d7b40e18",
        ...LAMBDA_IDS,
        frontdoorRequestId: "request-1",
        domain: "domain-a",
        telemetry: expect.objectContaining({
          event: "gateway_meta_left_out",
        }) as unknown,
      }),
    );
  });

  it.each([
    [
      "one its schema refuses",
      "SYNTHETIC-not-a-uuid",
      "#/format: must match format",
    ],
    [
      "an object",
      { id: REQUEST_ID },
      "not a string, a finite number or a boolean",
    ],
    [
      "a number JSON cannot write",
      Number.NaN,
      "not a string, a finite number or a boolean",
    ],
    ["null", null, "not a string, a finite number or a boolean"],
  ])(
    "leaves out %s, says where and never what, and still answers",
    async (_what, value, where) => {
      const handler = createHandler(
        testConfig(),
        testDeps({ meta, execute: reporting({ upstreamRequestId: value }) }),
      );

      await expect(handler(envelope())).resolves.toEqual({
        ok: true,
        outcome: "success",
        data: { id: "123" },
      });
      expect(capturedRecords()).toContainEqual(
        leftOutLine("upstreamRequestId", where),
      );
      expect(capturedOutput()).not.toContain("SYNTHETIC");
    },
  );

  it("answers all the same when a validator throws", async () => {
    const throwing: Validator = Object.assign(
      (_data: unknown): _data is unknown => {
        throw new Error("SYNTHETIC validator bug");
      },
      { errors: null },
    );
    const handler = createHandler(
      testConfig(),
      testDeps({
        meta: { upstreamRequestId: throwing },
        execute: reporting({ upstreamRequestId: REQUEST_ID }),
      }),
    );

    await expect(handler(envelope())).resolves.toEqual({
      ok: true,
      outcome: "success",
      data: { id: "123" },
    });
    expect(capturedOutput()).not.toContain("SYNTHETIC");
  });

  it("refuses a metadata validator that is not a function when the handler is created", () => {
    expect(() =>
      createHandler(
        testConfig(),
        testDeps({
          meta: { upstreamRequestId: undefined as unknown as Validator },
        }),
      ),
    ).toThrow(/Metadata "upstreamRequestId" has no validator function/);
  });

  it("returns what was reported before the upstream timed out", async () => {
    // 550ms of the invocation's time less the 500ms margin leaves a 50ms budget, which an
    // upstream that never answers outlasts.
    const handler = createHandler(
      testConfig(),
      testDeps({
        meta,
        execute: reporting({ upstreamRequestId: REQUEST_ID }, (ctx) =>
          ctx.upstream(() => new Promise<never>(() => undefined)),
        ),
      }),
      { remainingMs: () => 550 },
    );

    await expect(handler(envelope())).resolves.toEqual({
      ok: false,
      error: { code: "UPSTREAM_TIMEOUT" },
      meta: { upstreamRequestId: REQUEST_ID },
    });
  });

  it("finds a name an object inherits only if the gateway declared it", async () => {
    const undeclared = createHandler(
      testConfig(),
      testDeps({ meta, execute: reporting({ constructor: "SYNTHETIC" }) }),
    );
    expect(await undeclared(envelope())).not.toHaveProperty("meta");

    const declared = createHandler(
      testConfig(),
      testDeps({
        meta: { constructor: alwaysValid },
        execute: reporting({ constructor: "declared" }),
      }),
    );
    expect(await declared(envelope())).toMatchObject({
      meta: { constructor: "declared" },
    });
  });
});

describe("createHandler, on a call's IDs and the line when it finishes", () => {
  const TRACE_ID = "1-6756f1a0-5d3a9c0e7b2f41d8a6c4e913";

  const CALL_ID = "0d7e1c5a-3b8f-4e2a-9c61-f5a2d7b40e18";

  const INVOCATION = {
    deadline: NO_DEADLINE,
    clientContext: { custom: { traceId: TRACE_ID, callId: CALL_ID } },
    ...LAMBDA_IDS,
  };

  const IDS = { traceId: TRACE_ID, callId: CALL_ID, ...LAMBDA_IDS };

  const withDriverLine = (execute: HandlerDeps["execute"]) =>
    testDeps({
      execute: (ctx, ...rest) => {
        ctx.log.info("calling the upstream");
        return execute(ctx, ...rest);
      },
    });

  it("logs the caller's IDs, Lambda's, the token's and the domain's on every line, drivers' included", async () => {
    const handle = createGatewayHandler(
      testConfig(),
      withDriverLine(stubExecute),
    );

    await handle(envelope(), INVOCATION);

    const [driver, finished] = capturedRecords();
    const expected = {
      name: "test-gw",
      gateway: "test-gw",
      environment: "development",
      ...IDS,
      frontdoorRequestId: "request-1",
      domain: "domain-a",
      operation: "ping",
    };

    expect(driver).toMatchObject({ ...expected, msg: "calling the upstream" });
    expect(finished).toMatchObject({ ...expected, msg: "response" });
  });

  it.each([
    ["at the envelope", "not an envelope"],
    ["at the token", envelope({ secure: { token: "forged" } })],
  ])(
    "keeps a call refused %s in its trace, without what only a verified token gives",
    async (_, event) => {
      const handle = createGatewayHandler(testConfig(), testDeps());

      await handle(event, INVOCATION);

      const [line] = capturedRecords();

      expect(line).toMatchObject(IDS);
      expect(line).not.toHaveProperty("frontdoorRequestId");
      expect(line).not.toHaveProperty("domain");
    },
  );

  it("keeps the token's ID and domain on a call refused after the token step", async () => {
    const handle = createGatewayHandler(testConfig(), testDeps());

    await handle(envelope({ operation: "unknown" }), INVOCATION);

    expect(capturedRecords().at(-1)).toMatchObject({
      ...IDS,
      frontdoorRequestId: "request-1",
      domain: "domain-a",
      telemetry: {
        event: "gateway_call_refused",
        details: { code: "OPERATION_NOT_FOUND" },
      },
    });
  });

  it("answers as before when the caller sent no IDs it can use, and still logs Lambda's", async () => {
    const handle = createGatewayHandler(testConfig(), testDeps());

    await expect(
      handle(envelope(), {
        ...INVOCATION,
        clientContext: { custom: { traceId: "SYNTHETIC", callId: 7 } },
      }),
    ).resolves.toEqual({ ok: true, outcome: "success", data: { id: "123" } });

    const [line] = capturedRecords();

    expect(line).toMatchObject({ lambdaRequestId: "lambda-request-1" });
    expect(line).not.toHaveProperty("traceId");
    expect(line).not.toHaveProperty("callId");
    expect(capturedOutput()).not.toContain("SYNTHETIC");
  });

  it("carries no ID of one invocation into the next, which sent none", async () => {
    const handle = createGatewayHandler(testConfig(), testDeps());

    await handle(envelope(), INVOCATION);
    await handle(envelope({ secure: { token: "forged" } }), {
      deadline: NO_DEADLINE,
      lambdaRequestId: "lambda-request-2",
      functionVersion: "7",
    });

    const [, second] = capturedRecords();

    expect(second).toMatchObject({ lambdaRequestId: "lambda-request-2" });

    for (const field of ["traceId", "callId", "frontdoorRequestId", "domain"]) {
      expect(second).not.toHaveProperty(field);
    }
  });

  it("logs an answered call with its outcome, its duration, whether it started cold, and its health", async () => {
    const handle = createGatewayHandler(testConfig(), testDeps());

    await handle(envelope(), INVOCATION);
    await handle(envelope(), INVOCATION);

    const [first, second] = capturedRecords();

    expect(first).toMatchObject({
      telemetry: {
        event: "gateway_call_answered",
        details: {
          outcome: "success",
          durationMs: expect.any(Number) as unknown,
          coldStart: true,
          signal: "upstream_success",
          upstreamMs: 0,
          upstreamCallCount: 0,
        },
      },
    });
    expect(second).toMatchObject({
      telemetry: { details: { coldStart: false } },
    });
  });

  it("logs each call to the upstream with the call's IDs, and totals them on the call's line", async () => {
    const handle = createGatewayHandler(
      testConfig(),
      testDeps({
        execute: async (ctx) => {
          await ctx.upstream((_signal, attempt) => {
            attempt.answeredWith({ outcome: "success" });
            return Promise.resolve();
          });

          await ctx.upstream((_signal, attempt) => {
            attempt.replayed();
            attempt.answeredWith({ code: "UPSTREAM_REJECTED" });
            return Promise.resolve();
          });

          return { outcome: "success", data: {} };
        },
      }),
    );

    await handle(envelope(), INVOCATION);

    const [answered, rejected, call] = capturedRecords();

    const upstreamCall = (replayed: boolean, result: object) => ({
      ...IDS,
      frontdoorRequestId: "request-1",
      domain: "domain-a",
      operation: "ping",
      telemetry: {
        event: "gateway_upstream_called",
        details: {
          durationMs: expect.any(Number) as unknown,
          replayed,
          ...result,
        },
      },
    });

    expect(answered).toMatchObject({
      ...upstreamCall(false, { outcome: "success" }),
      level: 30,
      msg: "upstream: call answered",
    });
    expect(rejected).toMatchObject({
      ...upstreamCall(true, { code: "UPSTREAM_REJECTED" }),
      level: 40,
      msg: "upstream: call answered with an error",
    });
    expect(call).toMatchObject({
      telemetry: {
        event: "gateway_call_answered",
        details: {
          upstreamMs: expect.any(Number) as unknown,
          upstreamCallCount: 2,
        },
      },
    });
  });

  it("logs an upstream call that failed with the code the call ends with, never the error's message", async () => {
    const handle = createGatewayHandler(
      testConfig(),
      testDeps({
        execute: (ctx) =>
          ctx.upstream(() => Promise.reject(new Error("SYNTHETIC"))),
      }),
    );

    await handle(envelope(), INVOCATION);

    const [failed, call] = capturedRecords();

    expect(failed).toMatchObject({
      level: 40,
      msg: "upstream: call failed",
      telemetry: {
        event: "gateway_upstream_called",
        details: { replayed: false, code: "INTERNAL" },
      },
    });
    expect(call).toMatchObject({
      telemetry: {
        event: "gateway_call_failed",
        details: { upstreamCallCount: 1 },
      },
    });
    expect(capturedOutput()).not.toContain("SYNTHETIC");
  });

  it("logs a cache load the driver makes for a call with the call's IDs and operation", async () => {
    const timeLoad = cacheLoadTimer("secret");
    const handle = createGatewayHandler(
      testConfig(),
      testDeps({
        execute: async () => {
          await timeLoad(() => Promise.resolve({}));
          return { outcome: "success", data: {} };
        },
      }),
    );

    await handle(envelope(), INVOCATION);

    const [read] = capturedRecords();

    expect(read).toMatchObject({
      ...IDS,
      operation: "ping",
      msg: "The gateway secret was read",
      telemetry: {
        event: "gateway_cache_loaded",
        details: { cache: "secret", refresh: false },
      },
    });
  });

  it("logs a call refused with a declared code", async () => {
    const handle = createGatewayHandler(
      testConfig(),
      testDeps({
        execute: () =>
          Promise.reject(new GatewayError("NOT_FOUND", "not found")),
      }),
    );

    await handle(envelope(), INVOCATION);

    expect(capturedRecords().at(-1)).toMatchObject({
      operation: "ping",
      telemetry: {
        event: "gateway_call_refused",
        details: {
          code: "NOT_FOUND",
          durationMs: expect.any(Number) as unknown,
          coldStart: true,
          signal: "upstream_success",
        },
      },
    });
  });

  it.each([
    ["INTERNAL", 50, "unhandled"],
    ["INVALID_INPUT", 40, "none"],
    ["UPSTREAM_TIMEOUT", 40, "upstream_failure"],
  ] as const)(
    "logs a call refused with %s at level %i",
    async (code, level, signal) => {
      const handle = createGatewayHandler(
        testConfig(),
        testDeps({
          execute: () => Promise.reject(new GatewayError(code, "refused")),
        }),
      );

      await handle(envelope(), INVOCATION);

      expect(capturedRecords().at(-1)).toMatchObject({
        level,
        telemetry: {
          event: "gateway_call_refused",
          details: { code, signal },
        },
      });
    },
  );

  it("logs a call that failed with an undeclared error, with the step and where it was raised", async () => {
    const handle = createGatewayHandler(
      testConfig(),
      testDeps({ execute: () => Promise.reject(new Error("SYNTHETIC")) }),
    );

    await handle(envelope(), INVOCATION);

    const line = capturedRecords().at(-1);

    expect(line).toMatchObject({
      ...IDS,
      operation: "ping",
      telemetry: {
        event: "gateway_call_failed",
        details: {
          frames: expect.any(Array) as unknown,
          step: "execute",
          durationMs: expect.any(Number) as unknown,
          coldStart: true,
          signal: "unhandled",
        },
      },
    });
    expect(capturedOutput()).not.toContain("SYNTHETIC");
  });
});
