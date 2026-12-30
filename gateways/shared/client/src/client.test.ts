import { isRecord } from "@repo/utils/is-record";
import { assert, describe, expect, expectTypeOf, it, vi } from "vitest";

import type { LambdaSettings } from "./client.ts";
import { connect } from "./client.ts";
import type { SettledCall } from "./context.ts";
import { withCallerContext } from "./context.ts";
import { GatewayInvocationError } from "./invocation.ts";

// The shape a generated contract's `Operations` has.
interface Operations {
  readonly getUser: {
    readonly input: { readonly id: string };
    readonly result: {
      readonly outcome: "ok";
      readonly data: { readonly name: string };
    };
    readonly response:
      | { readonly ok: false; readonly error: { readonly code: string } }
      | {
          readonly ok: true;
          readonly outcome: "ok";
          readonly data: { readonly name: string };
        };
  };
  readonly deleteUser: {
    readonly input: { readonly userId: string };
    readonly result: { readonly outcome: "no_content"; readonly data: null };
    readonly response:
      | { readonly ok: false; readonly error: { readonly code: string } }
      | {
          readonly ok: true;
          readonly outcome: "no_content";
          readonly data: null;
        };
  };
  // An input with nothing a caller sends, as the contract writes one whose fields are all bound.
  readonly createUser: {
    readonly input: Record<string, never>;
    readonly result: { readonly outcome: "no_content"; readonly data: null };
    readonly response:
      | { readonly ok: false; readonly error: { readonly code: string } }
      | {
          readonly ok: true;
          readonly outcome: "no_content";
          readonly data: null;
        };
  };
}

interface Sent {
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
}

interface Answer {
  readonly statusCode: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body: string | Uint8Array;
}

// The function the fixture's id names, through its one alias.
const FUNCTION = "gateway-sandbox-fixture:live";

// The SDK's HTTP layer replaced: each request is recorded, and answered in turn. With no answers,
// a request waits until its signal aborts it, as the SDK's own handler does.
function stubbed(...answers: Answer[]) {
  const sent: Sent[] = [];
  const requestHandler = {
    handle(
      request: {
        path: string;
        headers: Record<string, string>;
        body?: unknown;
      },
      options?: { abortSignal?: AbortSignal },
    ) {
      sent.push({
        path: request.path,
        headers: request.headers,
        body:
          request.body instanceof Uint8Array
            ? JSON.parse(new TextDecoder().decode(request.body))
            : request.body,
      });
      const answer = answers[sent.length - 1] ?? answers.at(-1);
      if (answer === undefined) {
        return new Promise<never>((_, reject) => {
          options?.abortSignal?.addEventListener("abort", () => {
            reject(new DOMException("aborted", "AbortError"));
          });
        });
      }
      const body =
        typeof answer.body === "string"
          ? new TextEncoder().encode(answer.body)
          : answer.body;
      return Promise.resolve({
        response: {
          statusCode: answer.statusCode,
          headers: { ...answer.headers },
          body,
        },
      });
    },
  };
  const settings: LambdaSettings = {
    region: "eu-west-2",
    credentials: { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "secret" },
    requestHandler,
  };
  // Counted, to show the environment is asked for once.
  const asked = { count: 0 };
  const client = connect<Operations>(
    () => {
      asked.count += 1;
      return "sandbox";
    },
    "fixture",
    ["getUser", "deleteUser", "createUser"],
    settings,
  );
  return { client, sent, asked };
}

const answered = (envelope: unknown, headers = {}): Answer => ({
  statusCode: 200,
  headers,
  body: JSON.stringify(envelope),
});

// A call as a handler makes it, inside its caller's context.
const called = <T>(fn: () => T): T =>
  withCallerContext({ deadline: Date.now() + 60_000 }, fn);

const TRACE_ID = "1-5759e988-bd862e3fe1be46a994272793";

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function sentCustomContext({ headers }: Sent): Record<string, unknown> {
  const encoded = headers["x-amz-client-context"];

  assert.isDefined(encoded);

  const context: unknown = JSON.parse(
    Buffer.from(encoded, "base64").toString("utf-8"),
  );

  assert(isRecord(context));

  const { custom } = context;

  assert(isRecord(custom));

  return custom;
}

function withSettledCalls(fn: () => Promise<unknown>) {
  const settledCalls: SettledCall[] = [];

  const done = withCallerContext(
    {
      deadline: Date.now() + 60_000,
      traceId: TRACE_ID,
      onCallSettled: (call) => settledCalls.push(call),
    },
    fn,
  ).catch(() => undefined);

  return { settledCalls, done };
}

async function failure(promise: Promise<unknown>) {
  const error: unknown = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  assert.instanceOf(error, GatewayInvocationError);
  return error;
}

describe("connect", () => {
  it("invokes the gateway's function once, synchronously, with the envelope", async () => {
    const { client, sent } = stubbed(
      answered({ ok: true, outcome: "ok", data: { name: "Ada" } }),
    );
    await called(() => client.getUser({ id: "u1" }));

    expect(sent).toHaveLength(1);
    const [request] = sent;
    assert(request);
    expect(request.path).toBe(
      `/2015-03-31/functions/${encodeURIComponent(FUNCTION)}/invocations`,
    );
    expect(request.headers["x-amz-invocation-type"]).toBe("RequestResponse");
    // The execution log's tail is never asked for.
    expect(request.headers["x-amz-log-type"]).toBeUndefined();
    expect(request.body).toEqual({
      operation: "getUser",
      input: { id: "u1" },
    });
  });

  it("sends the secure values of its caller's context", async () => {
    const { client, sent } = stubbed(
      answered({ ok: true, outcome: "ok", data: { name: "Ada" } }),
    );
    const secure = { token: "a.caller.token" };
    await withCallerContext({ deadline: Date.now() + 60_000, secure }, () =>
      // Reached after an await, as a handler's calls are.
      Promise.resolve().then(() => client.getUser({ id: "u1" })),
    );
    expect(sent).toMatchObject([{ body: { secure } }]);
  });

  // The function each call invoked, by its name and alias.
  const invoked = (sent: readonly Sent[]) =>
    sent.map(({ path }) =>
      decodeURIComponent(
        path.replace(/^\/2015-03-31\/functions\/(.*)\/invocations$/, "$1"),
      ),
    );

  it("invokes the gateway's mock when its caller chose it", async () => {
    const { client, sent } = stubbed(
      answered({ ok: true, outcome: "ok", data: { name: "Ada" } }),
    );
    await withCallerContext(
      { deadline: Date.now() + 60_000, mockGateways: ["fixture"] },
      () => client.getUser({ id: "u1" }),
    );

    expect(invoked(sent)).toEqual(["gateway-sandbox-fixture-mock:live"]);
  });

  it("invokes the gateway when its caller chose no mocks", async () => {
    const { client, sent } = stubbed(
      answered({ ok: true, outcome: "ok", data: { name: "Ada" } }),
    );
    await withCallerContext(
      { deadline: Date.now() + 60_000, mockGateways: [] },
      () => client.getUser({ id: "u1" }),
    );

    expect(invoked(sent)).toEqual([FUNCTION]);
  });

  it("invokes the gateway when its caller chose another gateway's mock", async () => {
    const { client, sent } = stubbed(
      answered({ ok: true, outcome: "ok", data: { name: "Ada" } }),
    );
    await withCallerContext(
      { deadline: Date.now() + 60_000, mockGateways: ["another-gateway"] },
      () => client.getUser({ id: "u1" }),
    );

    expect(invoked(sent)).toEqual([FUNCTION]);
  });

  it("asks for the environment once, whether it invokes the gateway or its mock", async () => {
    const { client, asked } = stubbed(
      answered({ ok: true, outcome: "ok", data: { name: "Ada" } }),
    );
    const deadline = Date.now() + 60_000;
    await withCallerContext({ deadline, mockGateways: ["fixture"] }, () =>
      client.getUser({ id: "u1" }),
    );
    await withCallerContext({ deadline, mockGateways: [] }, () =>
      client.getUser({ id: "u2" }),
    );

    expect(asked.count).toBe(1);
  });

  it("stops waiting at its caller's deadline", async () => {
    const { client, sent } = stubbed();
    const error = await failure(
      withCallerContext({ deadline: Date.now() + 50 }, () =>
        client.getUser({ id: "u1" }),
      ),
    );
    expect(error.reason).toBe("timed_out");
    expect(error.message).toBe(
      "The caller's deadline passed before the gateway answered",
    );
    expect(sent).toHaveLength(1);
  });

  it("sends nothing once its caller's deadline has passed", async () => {
    const { client, sent } = stubbed(
      answered({ ok: true, outcome: "ok", data: { name: "Ada" } }),
    );
    const error = await failure(
      withCallerContext({ deadline: Date.now() - 1 }, () =>
        client.getUser({ id: "u1" }),
      ),
    );
    expect(error.reason).toBe("timed_out");
    expect(sent).toHaveLength(0);
  });

  it.each([
    ["between two milliseconds", 60_000.5, 60_000],
    ["further ahead than a timer can wait", 3_000_000_000, 2_147_483_647],
    ["further ahead than a timer takes", 5_000_000_000, 2_147_483_647],
  ])("makes a call whose deadline is %s", async (_, ahead, waited) => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const timeout = vi.spyOn(AbortSignal, "timeout");
    try {
      const { client } = stubbed(
        answered({ ok: true, outcome: "ok", data: { name: "Ada" } }),
      );
      const response = await withCallerContext({ deadline: now + ahead }, () =>
        client.getUser({ id: "u1" }),
      );
      expect(response.ok).toBe(true);
      expect(timeout.mock.calls).toEqual([[waited]]);
    } finally {
      timeout.mockRestore();
      clock.mockRestore();
    }
  });

  it("refuses a call made outside a caller context, sending nothing", async () => {
    const { client, sent } = stubbed(
      answered({ ok: true, outcome: "ok", data: { name: "Ada" } }),
    );
    await expect(client.getUser({ id: "u1" })).rejects.toThrow(
      "A gateway call must be made inside withCallerContext, which the domain SDK sets for a handler.",
    );
    expect(sent).toHaveLength(0);
  });

  it("refuses a deadline that is not a time", () => {
    expect(() => withCallerContext({ deadline: Number.NaN }, () => 1)).toThrow(
      "A caller's deadline must be a finite number of milliseconds since the epoch.",
    );
  });

  it("returns a success as the gateway answered it", async () => {
    const { client } = stubbed(
      answered({
        ok: true,
        outcome: "ok",
        data: { name: "Ada" },
        meta: { requestId: "r1" },
      }),
    );
    await expect(called(() => client.getUser({ id: "u1" }))).resolves.toEqual({
      ok: true,
      outcome: "ok",
      data: { name: "Ada" },
      meta: { requestId: "r1" },
    });
  });

  it("returns an error envelope rather than throwing it", async () => {
    const { client } = stubbed(
      answered({ ok: false, error: { code: "NOT_FOUND" } }),
    );
    await expect(called(() => client.getUser({ id: "u1" }))).resolves.toEqual({
      ok: false,
      error: { code: "NOT_FOUND" },
    });
  });

  it("keeps only an envelope's own fields", async () => {
    const { client } = stubbed(
      answered({
        ok: false,
        error: { code: "INTERNAL", message: "boom" },
        stack: "at handler",
      }),
    );
    await expect(called(() => client.getUser({ id: "u1" }))).resolves.toEqual({
      ok: false,
      error: { code: "INTERNAL" },
    });
  });

  it("leaves out a meta value that is not a scalar", async () => {
    const { client } = stubbed(
      answered({
        ok: true,
        outcome: "ok",
        data: { name: "Ada" },
        meta: { requestId: "r1", nested: { a: 1 }, absent: null },
      }),
      answered({
        ok: true,
        outcome: "ok",
        data: { name: "Ada" },
        meta: ["r1"],
      }),
      answered({
        ok: true,
        outcome: "ok",
        data: { name: "Ada" },
        meta: { nested: { a: 1 } },
      }),
    );
    await expect(
      called(() => client.getUser({ id: "u1" })),
    ).resolves.toMatchObject({
      meta: { requestId: "r1" },
    });
    await expect(
      called(() => client.getUser({ id: "u1" })),
    ).resolves.not.toHaveProperty("meta");
    // Nothing left of it is no meta at all, rather than an empty one.
    await expect(
      called(() => client.getUser({ id: "u1" })),
    ).resolves.not.toHaveProperty("meta");
  });

  it.each([
    ["is not JSON", "{"],
    ["is not UTF-8", new Uint8Array([0x22, 0xff, 0x22])],
    ["is not an object", "[]"],
    ["has no ok", JSON.stringify({ outcome: "ok", data: {} })],
    ["has no outcome", JSON.stringify({ ok: true, data: {} })],
    ["has no data", JSON.stringify({ ok: true, outcome: "ok" })],
    ["has no error", JSON.stringify({ ok: false })],
    [
      "has an unknown error code",
      JSON.stringify({ ok: false, error: { code: "TEAPOT" } }),
    ],
    [
      "has an inherited name as its code",
      JSON.stringify({ ok: false, error: { code: "toString" } }),
    ],
    ["is empty", ""],
  ])("refuses an answer that %s", async (_, body) => {
    const { client } = stubbed({ statusCode: 200, body });
    const error = await failure(called(() => client.getUser({ id: "u1" })));
    expect(error.reason).toBe("invalid_response");
  });

  it.each([
    ["before it is sent", Date.now() - 1, []],
    [
      "once it is answered",
      Date.now() + 60_000,
      [{ statusCode: 200, body: "[]" }],
    ],
  ])(
    "names the gateway and the operation of a call that fails %s",
    async (_, deadline, answers) => {
      const { client } = stubbed(...answers);
      const error = await failure(
        withCallerContext({ deadline }, () =>
          client.deleteUser({ userId: "u1" }),
        ),
      );
      expect(error).toMatchObject({
        gateway: "fixture",
        operation: "deleteUser",
      });
    },
  );

  it("leaves the call out of an error created without one", () => {
    const error = new GatewayInvocationError("aborted", "Abandoned");
    expect(error.gateway).toBeUndefined();
    expect(error.operation).toBeUndefined();
  });

  it("reports a function error without its payload", async () => {
    const { client } = stubbed(
      answered(
        { errorType: "Sandbox.Timedout", errorMessage: "user u1 timed out" },
        { "x-amz-function-error": "Unhandled" },
      ),
    );
    const error = await failure(called(() => client.getUser({ id: "u1" })));
    expect(error.reason).toBe("function_error");
    expect(error.message).toBe("The gateway's function failed: Unhandled");
  });

  it.each([
    [429, "TooManyRequestsException"],
    [500, "ServiceException"],
    [502, "EC2UnexpectedException"],
  ])(
    "sends a call Lambda refuses with %i only once",
    async (statusCode, type) => {
      const { client, sent } = stubbed({
        statusCode,
        headers: {
          "content-type": "application/json",
          "x-amzn-errortype": type,
        },
        body: JSON.stringify({ Type: "Service", message: "for user u1" }),
      });
      const error = await failure(called(() => client.getUser({ id: "u1" })));
      expect(sent).toHaveLength(1);
      expect(error.reason).toBe("invoke_failed");
      expect(error.message).toBe(`The gateway could not be invoked: ${type}`);
    },
  );

  it("reports a call its signal stopped as abandoned, within a deadline too", async () => {
    const { client, sent } = stubbed();
    const controller = new AbortController();
    const call = withCallerContext({ deadline: Date.now() + 60_000 }, () =>
      client.getUser({ id: "u1" }, { signal: controller.signal }),
    );
    await expect.poll(() => sent).toHaveLength(1);
    controller.abort();
    const error = await failure(call);
    expect(error.reason).toBe("aborted");
    expect(sent).toHaveLength(1);
  });

  it("refuses an id that cannot name a gateway's function, as it is created", () => {
    expect(() => connect(() => "sandbox", "fixture:other", [])).toThrow(
      /The gateway id .* must be/,
    );
  });

  it("asks for the environment on the first call, not as it is created", async () => {
    const { client, asked } = stubbed(
      answered({ ok: true, outcome: "ok", data: { name: "Ada" } }),
    );
    expect(asked.count).toBe(0);
    await called(() => client.getUser({ id: "u1" }));
    await called(() => client.getUser({ id: "u2" }));
    expect(asked.count).toBe(1);
  });

  it("refuses a call in an environment that cannot name a gateway's function", async () => {
    const client = connect<Operations>(() => "Sandbox", "fixture", ["getUser"]);
    await expect(called(() => client.getUser({ id: "u1" }))).rejects.toThrow(
      /The environment .* must be/,
    );
  });

  it("sends each operation's own name and input", async () => {
    const { client, sent } = stubbed(
      answered({ ok: true, outcome: "no_content", data: null }),
      answered({ ok: true, outcome: "ok", data: { name: "Ada" } }),
    );
    await called(() => client.deleteUser({ userId: "u2" }));
    await called(() => client.getUser({ id: "u1" }));
    expect(sent.map(({ body }) => body)).toEqual([
      { operation: "deleteUser", input: { userId: "u2" } },
      { operation: "getUser", input: { id: "u1" } },
    ]);
  });

  it("sends an input left out as an empty object", async () => {
    const { client, sent } = stubbed(
      answered({ ok: true, outcome: "no_content", data: null }),
    );
    await called(() => client.createUser());
    await called(() => client.createUser(undefined, {}));
    expect(sent.map(({ body }) => body)).toEqual([
      { operation: "createUser", input: {} },
      { operation: "createUser", input: {} },
    ]);
  });

  it("has a function for each operation, and nothing else", () => {
    const { client } = stubbed();
    expect(Object.keys(client)).toEqual([
      "getUser",
      "deleteUser",
      "createUser",
    ]);
    // Not a promise, so a client can be returned from an async function.
    expect(client).not.toHaveProperty("then");
  });

  it("types each operation's function by the contract", () => {
    const { client } = stubbed();
    expectTypeOf(client.getUser).parameter(0).toEqualTypeOf<{
      readonly id: string;
    }>();
    expectTypeOf(client.getUser).returns.resolves.toEqualTypeOf<
      Operations["getUser"]["response"]
    >();
    expectTypeOf(client.deleteUser).parameter(0).toEqualTypeOf<{
      readonly userId: string;
    }>();
    expectTypeOf(client.deleteUser).returns.resolves.toEqualTypeOf<
      Operations["deleteUser"]["response"]
    >();

    // Only the contract's operations have a function, and every call goes through one.
    expectTypeOf(client).not.toHaveProperty("listUsers");
    expectTypeOf(client).not.toHaveProperty("call");

    // Checked by the compiler, never run.
    const unsent = () =>
      // @ts-expect-error the input is the operation's
      client.getUser({ name: "Ada" });
    const misrouted = () =>
      // @ts-expect-error one operation's input is not another's
      client.deleteUser({ id: "u1" });
    const unfilled = () =>
      // @ts-expect-error an input with a required field can't be left out
      client.getUser();
    const filled = () =>
      // @ts-expect-error an input with nothing to send takes nothing
      client.createUser({ appId: "someone" });
    expect(unsent).toBeTypeOf("function");
    expect(misrouted).toBeTypeOf("function");
    expect(unfilled).toBeTypeOf("function");
    expect(filled).toBeTypeOf("function");
    expectTypeOf(client.createUser).toBeCallableWith();
    expectTypeOf(client.createUser).toBeCallableWith({});
  });

  describe("the call's context", () => {
    it("sends its caller's trace ID and a call ID beside the envelope", async () => {
      const { client, sent } = stubbed(
        answered({ ok: true, outcome: "ok", data: { name: "Ada" } }),
      );

      await withSettledCalls(() => client.getUser({ id: "u1" })).done;

      const [request] = sent;

      assert.isDefined(request);

      expect(sentCustomContext(request)).toEqual({
        traceId: TRACE_ID,
        callId: expect.stringMatching(UUID) as string,
      });
      expect(request.body).toEqual({
        operation: "getUser",
        input: { id: "u1" },
      });
    });

    it("sends a call ID alone for a caller without a trace ID", async () => {
      const { client, sent } = stubbed(
        answered({ ok: true, outcome: "ok", data: { name: "Ada" } }),
      );

      await called(() => client.getUser({ id: "u1" }));

      const [request] = sent;

      assert.isDefined(request);

      expect(sentCustomContext(request)).toEqual({
        callId: expect.stringMatching(UUID) as string,
      });
    });

    it("leaves out a trace ID that isn't one, and still sends the call", async () => {
      const { client, sent } = stubbed(
        answered({ ok: true, outcome: "ok", data: { name: "Ada" } }),
      );

      await expect(
        withCallerContext(
          { deadline: Date.now() + 60_000, traceId: "x".repeat(4_000) },
          () => client.getUser({ id: "u1" }),
        ),
      ).resolves.toMatchObject({ ok: true });

      const [request] = sent;

      assert.isDefined(request);

      expect(sentCustomContext(request)).toEqual({
        callId: expect.stringMatching(UUID) as string,
      });
    });

    it("gives each call its own ID, in parallel and in turn", async () => {
      const { client, sent } = stubbed(
        answered({ ok: true, outcome: "ok", data: { name: "Ada" } }),
      );

      await called(async () => {
        await Promise.all([
          client.getUser({ id: "u1" }),
          client.getUser({ id: "u2" }),
        ]);
        await client.getUser({ id: "u3" });
      });

      const ids = sent.map((request) => sentCustomContext(request).callId);

      expect(new Set(ids).size).toBe(3);
    });
  });

  describe("a call that settles", () => {
    it("is timed from when it began, overlapping a call made beside it", async () => {
      const { client } = stubbed(
        answered({ ok: true, outcome: "ok", data: { name: "Ada" } }),
      );

      const { settledCalls, done } = withSettledCalls(() =>
        Promise.all([
          client.getUser({ id: "u1" }),
          client.getUser({ id: "u2" }),
        ]),
      );

      await done;

      const [first, second] = settledCalls;

      assert.isDefined(first);
      assert.isDefined(second);

      expect(first.callId).not.toBe(second.callId);
      expect(second.startedAt).toBeLessThanOrEqual(
        first.startedAt + first.durationMs,
      );
      expect(first.startedAt).toBeLessThanOrEqual(
        second.startedAt + second.durationMs,
      );
    });

    it("is passed on once, with its outcome, ID and timing", async () => {
      const { client, sent } = stubbed(
        answered({
          ok: true,
          outcome: "ok",
          data: { name: "Ada" },
          meta: { requestId: "r1" },
        }),
      );
      const before = Date.now();

      const { settledCalls, done } = withSettledCalls(() =>
        client.getUser({ id: "u1" }),
      );

      await done;

      const [request] = sent;

      assert.isDefined(request);

      const { callId } = sentCustomContext(request);

      expect(settledCalls).toEqual([
        {
          gateway: "fixture",
          operation: "getUser",
          callId,
          startedAt: expect.any(Number) as number,
          durationMs: expect.any(Number) as number,
          result: { outcome: "ok" },
        },
      ]);
      const [settled] = settledCalls;

      assert.isDefined(settled);

      expect(settled.startedAt).toBeGreaterThanOrEqual(before);
      expect(settled.durationMs).toBeGreaterThanOrEqual(0);
    });

    it("is passed on with an error envelope's code", async () => {
      const { client } = stubbed(
        answered({ ok: false, error: { code: "NOT_FOUND" } }),
      );

      const { settledCalls, done } = withSettledCalls(() =>
        client.getUser({ id: "u1" }),
      );

      await done;

      expect(settledCalls).toMatchObject([{ result: { code: "NOT_FOUND" } }]);
    });

    it.each<[string, Answer, string]>([
      [
        "the function failed",
        answered({}, { "x-amz-function-error": "Unhandled" }),
        "function_error",
      ],
      [
        "the answer is not an envelope",
        { statusCode: 200, body: "[]" },
        "invalid_response",
      ],
      [
        "Lambda refused it",
        {
          statusCode: 429,
          headers: { "x-amzn-errortype": "TooManyRequestsException" },
          body: "{}",
        },
        "invoke_failed",
      ],
    ])("is passed on with its reason when %s", async (_, answer, reason) => {
      const { client } = stubbed(answer);

      const { settledCalls, done } = withSettledCalls(() =>
        client.getUser({ id: "u1" }),
      );

      await done;

      expect(settledCalls).toMatchObject([{ result: { reason } }]);
    });

    it("is passed on when its caller's deadline passed before it was sent", async () => {
      const { client, sent } = stubbed();
      const settledCalls: SettledCall[] = [];

      await failure(
        withCallerContext(
          {
            deadline: Date.now() - 1,
            onCallSettled: (call) => settledCalls.push(call),
          },
          () => client.getUser({ id: "u1" }),
        ),
      );

      expect(sent).toHaveLength(0);
      expect(settledCalls).toMatchObject([{ result: { reason: "timed_out" } }]);
    });

    it("returns the gateway's answer when onCallSettled throws", async () => {
      const { client } = stubbed(
        answered({ ok: true, outcome: "ok", data: { name: "Ada" } }),
        answered({ ok: false, error: { code: "NOT_FOUND" } }),
      );
      const caller = {
        deadline: Date.now() + 60_000,
        onCallSettled: () => {
          throw new Error("onCallSettled failed");
        },
      };

      await expect(
        withCallerContext(caller, () => client.getUser({ id: "u1" })),
      ).resolves.toMatchObject({ ok: true });
      await expect(
        withCallerContext(caller, () => client.getUser({ id: "u1" })),
      ).resolves.toMatchObject({ ok: false });
    });

    it("returns the gateway's answer when an async onCallSettled rejects", async () => {
      const { client } = stubbed(
        answered({ ok: true, outcome: "ok", data: { name: "Ada" } }),
      );
      const unhandled: unknown[] = [];
      const record = (reason: unknown) => unhandled.push(reason);

      process.on("unhandledRejection", record);

      try {
        await expect(
          withCallerContext(
            {
              deadline: Date.now() + 60_000,
              // eslint-disable-next-line @typescript-eslint/no-misused-promises -- the case under test
              onCallSettled: async () => {
                await Promise.resolve();

                throw new Error("onCallSettled failed");
              },
            },
            () => client.getUser({ id: "u1" }),
          ),
        ).resolves.toMatchObject({ ok: true });

        await new Promise((resolve) => setImmediate(resolve));
      } finally {
        process.off("unhandledRejection", record);
      }

      expect(unhandled).toEqual([]);
    });

    it("throws the call's own failure when onCallSettled throws", async () => {
      const { client } = stubbed({ statusCode: 200, body: "[]" });

      const error = await failure(
        withCallerContext(
          {
            deadline: Date.now() + 60_000,
            onCallSettled: () => {
              throw new Error("onCallSettled failed");
            },
          },
          () => client.getUser({ id: "u1" }),
        ),
      );

      expect(error.reason).toBe("invalid_response");
    });

    it("is not started for an input that can't be serialised, which throws its own error", async () => {
      const { client, sent } = stubbed(
        answered({ ok: true, outcome: "ok", data: { name: "Ada" } }),
      );
      const settledCalls: SettledCall[] = [];

      await expect(
        withCallerContext(
          {
            deadline: Date.now() + 60_000,
            onCallSettled: (call) => settledCalls.push(call),
          },
          // @ts-expect-error JSON can't hold a BigInt
          () => client.getUser({ id: 1n }),
        ),
      ).rejects.toThrow(TypeError);
      expect(sent).toHaveLength(0);
      expect(settledCalls).toEqual([]);
    });

    it("is not passed on when the client can't name the gateway", async () => {
      const client = connect<Operations>(() => "Sandbox", "fixture", [
        "getUser",
      ]);

      const { settledCalls, done } = withSettledCalls(() =>
        client.getUser({ id: "u1" }),
      );

      await done;

      expect(settledCalls).toEqual([]);
    });
  });
});
