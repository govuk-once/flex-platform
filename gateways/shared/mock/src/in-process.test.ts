import type { Validator } from "@repo/gateway-core";
import type { HandlerConfig } from "@repo/gateway-runtime/handler";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { GatewayFixtures } from "./fixtures.ts";
import { createInProcessGateway } from "./in-process.ts";

const NOW = Date.parse("2026-12-09T12:00:00Z");
const IAT = NOW / 1000;

const CLAIMS = {
  pairwiseId: "mock-pairwise-id",
  service: "app",
  pushId: "mock-push-id",
};

const b64 = (value: unknown) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");

// A token as the edge would sign it, with a signature of the right length that nothing checks.
function token(
  payload: Record<string, unknown> = {},
  header: Record<string, unknown> = {},
): string {
  return [
    b64({ alg: "EdDSA", typ: "JWT", kid: "20261209T110000Z", ...header }),
    b64({
      ...CLAIMS,
      aud: "flex:sandbox:gateways",
      iat: IAT,
      exp: IAT + 60,
      jti: "mock-request-id",
      domain: "domain-a",
      mockGateways: ["fixture"],
      ...payload,
    }),
    Buffer.alloc(64).toString("base64url"),
  ].join(".");
}

const CONFIG: HandlerConfig = {
  id: "fixture",
  operations: {
    getProfile: { secure: { userId: "pairwiseId" } },
    getTopic: {},
  },
};

const FIXTURES: GatewayFixtures = {
  getProfile: {
    default: {
      outcome: "ok",
      data: { id: { $caller: "pairwiseId" }, push: { $caller: "pushId" } },
      meta: { requestId: "mock-request-1" },
    },
    cases: [
      { when: { userId: "mock-missing" }, error: "NOT_FOUND" },
      {
        when: { userId: "mock-pairwise-id", view: "full" },
        outcome: "ok",
        data: { id: "full" },
      },
    ],
  },
  getTopic: {
    default: { outcome: "ok", data: { topic: "default" } },
    cases: [
      {
        when: { name: "mock-gone" },
        error: "NOT_FOUND",
        meta: { requestId: "mock-request-2" },
      },
    ],
  },
};

// Stands for a generated validator: an object of the fields it names, each a string, and no other,
// holding those it requires.
function validator(fields: readonly string[], required: readonly string[]) {
  const validate = ((data: unknown) =>
    typeof data === "object" &&
    data !== null &&
    !Array.isArray(data) &&
    Object.entries(data).every(
      ([key, value]) => fields.includes(key) && typeof value === "string",
    ) &&
    required.every((key) => Object.hasOwn(data, key))) as Validator;
  return validate;
}

const anything = (() => true) as unknown as Validator;

const VALIDATORS = {
  getProfile: {
    input: validator(["userId", "view"], ["userId"]),
    outcomes: { ok: anything },
  },
  getTopic: { input: validator(["name"], []), outcomes: { ok: anything } },
};

const META = { requestId: anything };

// Called as the client calls it: the envelope the gateway would be sent, and the caller's deadline.
const mock =
  (fixtures: GatewayFixtures = FIXTURES) =>
  (operation: string, input: unknown, callerToken: string | undefined) =>
    createInProcessGateway({
      config: CONFIG,
      fixtures,
      validators: VALIDATORS,
      meta: META,
      now: () => NOW,
    })(
      {
        operation,
        input,
        ...(callerToken === undefined
          ? {}
          : { secure: { token: callerToken } }),
      },
      { deadline: { remainingMs: () => 10_000 } },
    );

let stderr: string[];

beforeEach(() => {
  stderr = [];
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    stderr.push(String(chunk));
    return true;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("createInProcessGateway", () => {
  it("answers from the default, with the caller's own claims and the fixture's meta", async () => {
    expect(await mock()("getProfile", {}, token())).toEqual({
      ok: true,
      outcome: "ok",
      data: { id: "mock-pairwise-id", push: "mock-push-id" },
      meta: { requestId: "mock-request-1" },
    });
  });

  it("answers from the first case the input matches, with its bound fields set", async () => {
    expect(await mock()("getProfile", { view: "full" }, token())).toEqual({
      ok: true,
      outcome: "ok",
      data: { id: "full" },
    });
    expect(
      await mock()("getProfile", {}, token({ pairwiseId: "mock-missing" })),
    ).toEqual({ ok: false, error: { code: "NOT_FOUND" } });
  });

  it("answers a case's error with its meta", async () => {
    expect(await mock()("getTopic", { name: "mock-gone" }, token())).toEqual({
      ok: false,
      error: { code: "NOT_FOUND" },
      meta: { requestId: "mock-request-2" },
    });
  });

  it("answers as the token chooses from this gateway, and no other's choice", async () => {
    const choosing = (mockAnswers: object) =>
      token({ mockGateways: ["fixture", "other"], mockAnswers });

    expect(
      await mock()(
        "getProfile",
        {},
        choosing({ fixture: { getProfile: "UPSTREAM_TIMEOUT" } }),
      ),
    ).toEqual({ ok: false, error: { code: "UPSTREAM_TIMEOUT" } });
    expect(
      await mock()(
        "getTopic",
        {},
        choosing({ other: { getTopic: "NOT_FOUND" } }),
      ),
    ).toEqual({ ok: true, outcome: "ok", data: { topic: "default" } });
  });

  it("validates the input before a chosen answer, as before any", async () => {
    const chosen = token({
      mockAnswers: { fixture: { getTopic: "NOT_FOUND" } },
    });

    expect(await mock()("getTopic", { name: 1 }, chosen)).toEqual({
      ok: false,
      error: { code: "INVALID_INPUT" },
    });
  });

  it("refuses an input that sets a bound field, as the gateway does", async () => {
    expect(
      await mock()("getProfile", { userId: "someone-else" }, token()),
    ).toEqual({ ok: false, error: { code: "INVALID_INPUT" } });
  });

  it("refuses an input its validator refuses", async () => {
    expect(await mock()("getTopic", { name: 1 }, token())).toEqual({
      ok: false,
      error: { code: "INVALID_INPUT" },
    });
    expect(await mock()("getTopic", { other: "x" }, token())).toEqual({
      ok: false,
      error: { code: "INVALID_INPUT" },
    });
  });

  it("refuses an operation the gateway doesn't have, even one every object inherits", async () => {
    for (const operation of ["getNothing", "constructor", "toString"]) {
      expect(await mock()(operation, {}, token())).toEqual({
        ok: false,
        error: { code: "OPERATION_NOT_FOUND" },
      });
    }
  });

  it("checks the token before the operation, so a caller without one learns nothing of them", async () => {
    expect(await mock()("getNothing", {}, undefined)).toEqual({
      ok: false,
      error: { code: "UNAUTHENTICATED" },
    });
  });

  it("refuses a call without a token as UNAUTHENTICATED", async () => {
    for (const missing of [undefined, ""]) {
      expect(await mock()("getTopic", {}, missing)).toEqual({
        ok: false,
        error: { code: "UNAUTHENTICATED" },
      });
    }
  });

  it("refuses a token that doesn't choose this gateway's mock, as the deployed mock does", async () => {
    for (const payload of [
      { mockGateways: undefined },
      { mockGateways: ["other"] },
    ]) {
      expect(await mock()("getTopic", {}, token(payload))).toEqual({
        ok: false,
        error: { code: "UNAUTHENTICATED" },
      });
    }
  });

  it.each<[string, string]>([
    ["no pairwise ID", token({ pairwiseId: undefined })],
    ["an empty service", token({ service: "" })],
    ["a push ID that isn't a string", token({ pushId: 7 })],
    ["no token ID", token({ jti: undefined })],
    ["an empty choice of mocks", token({ mockGateways: [] })],
    ["an expired token", token({ iat: IAT - 120, exp: IAT - 60 })],
    ["a lifetime longer than a minute", token({ exp: IAT + 120 })],
    ["another algorithm", token({}, { alg: "none" })],
    ["a key ID of another form", token({}, { kid: "key-1" })],
    ["a signature of the wrong length", `${token().slice(0, -4)}`],
    ["two segments", token().split(".").slice(0, 2).join(".")],
  ])("refuses a token with %s as the gateway does", async (_case, refused) => {
    expect(await mock()("getTopic", {}, refused)).toEqual({
      ok: false,
      error: { code: "SECURE_SIGNATURE_INVALID" },
    });
  });

  it("prints nothing for the calls it refuses", async () => {
    await mock()("getProfile", { userId: "someone-else" }, token());
    await mock()("getTopic", {}, undefined);
    await mock()("getTopic", { name: "mock-gone" }, token());

    expect(stderr).toEqual([]);
  });

  it("answers a bug in the mock as INTERNAL, and prints what it was", async () => {
    const broken: GatewayFixtures = {
      ...FIXTURES,
      getTopic: { default: { outcome: "ok", data: { $caller: "sub" } } },
    };

    expect(await mock(broken)("getTopic", {}, token())).toEqual({
      ok: false,
      error: { code: "INTERNAL" },
    });
    expect(stderr).toHaveLength(1);
    expect(JSON.parse(stderr[0] ?? "")).toMatchObject({
      name: "fixture",
      operation: "getTopic",
      telemetry: {
        event: "gateway_call_refused",
        details: { code: "INTERNAL" },
      },
      msg: "The fixture holds a reference to the caller that names no claim",
    });
  });

  it("refuses, as it is created, a configuration it has no validators for", () => {
    expect(() =>
      createInProcessGateway({
        config: { id: "fixture", operations: { getOther: {} } },
        fixtures: FIXTURES,
        validators: VALIDATORS,
      }),
    ).toThrow(/getOther/);
  });
});
