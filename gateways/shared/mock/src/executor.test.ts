import type { DriverContext, DriverLogFields } from "@repo/gateway-core";
import { GatewayError } from "@repo/gateway-runtime/errors";
import type { ChosenAnswers } from "@repo/gateway-runtime/handler";
import { assert, describe, expect, it } from "vitest";

import { createMockExecutor, matches } from "./executor.ts";
import type { GatewayFixtures } from "./fixtures.ts";

const CALLER = {
  pairwiseId: "mock-pairwise-id",
  service: "app",
  pushId: "mock-push-id",
};

interface Recorded {
  readonly ctx: DriverContext;
  readonly meta: [string, unknown][];
  readonly logs: [string, DriverLogFields | undefined][];
}

function context(): Recorded {
  const meta: [string, unknown][] = [];
  const logs: [string, DriverLogFields | undefined][] = [];
  const ctx: DriverContext = {
    caller: CALLER,
    log: {
      info: (message, fields) => logs.push([message, fields]),
      warn: (message, fields) => logs.push([message, fields]),
    },
    upstream: () => Promise.reject(new Error("the mock calls no upstream")),
    meta: (name, value) => meta.push([name, value]),
  };
  return { ctx, meta, logs };
}

const FIXTURES: GatewayFixtures = {
  getUser: {
    default: { outcome: "ok", data: { id: "mock-user", tags: ["a"] } },
    cases: [
      {
        when: { payload: { id: "mock-missing" } },
        error: "NOT_FOUND",
        meta: { requestId: "mock-request-404" },
      },
      {
        when: { payload: { id: "mock-alice", tags: ["x", "y"] } },
        outcome: "ok",
        data: { id: "mock-alice" },
        meta: { requestId: "mock-request-alice" },
      },
      {
        when: { payload: { id: "mock-alice" } },
        outcome: "ok",
        data: { id: "mock-alice-without-tags" },
      },
    ],
    answers: {
      "mock-renamed": {
        outcome: "ok",
        data: { id: { $caller: "pairwiseId" } },
        meta: { requestId: "mock-request-renamed" },
      },
      "mock-busy": {
        error: "RATE_LIMITED",
        meta: { requestId: "mock-request-busy" },
      },
    },
  },
  deleteUser: { default: { outcome: "no_content", data: null } },
  getMe: {
    default: {
      outcome: "ok",
      data: {
        id: { $caller: "pairwiseId" },
        devices: [{ pushId: { $caller: "pushId" }, kind: "phone" }],
      },
    },
  },
  getBroken: {
    default: { outcome: "ok", data: { id: { $caller: "email" } } },
  },
};

describe("matches", () => {
  it("matches an input holding every field the case names, at the same place", () => {
    expect(
      matches(
        { payload: { id: "a" } },
        { payload: { id: "a", other: 1 }, more: true },
      ),
    ).toBe(true);
    expect(matches({ payload: { id: "a" } }, { payload: { id: "b" } })).toBe(
      false,
    );
    expect(matches({ payload: { id: "a" } }, { payload: {} })).toBe(false);
    expect(matches({ payload: { id: "a" } }, { payload: "a" })).toBe(false);
  });

  it("compares an array whole, not as a pattern", () => {
    expect(matches({ tags: ["x", "y"] }, { tags: ["x", "y"] })).toBe(true);
    expect(matches({ tags: ["x"] }, { tags: ["x", "y"] })).toBe(false);
    expect(matches({ tags: ["y", "x"] }, { tags: ["x", "y"] })).toBe(false);
  });

  it("tells null from a missing field", () => {
    expect(matches({ id: null }, { id: null })).toBe(true);
    expect(matches({ id: null }, {})).toBe(false);
  });
});

describe("createMockExecutor", () => {
  const mock = createMockExecutor(FIXTURES);

  const execute = (
    ctx: DriverContext,
    operation: string,
    input: unknown,
    chosen: ChosenAnswers = {},
  ) => mock(ctx, operation, input, chosen);

  it("answers with the default when no case matches", async () => {
    const { ctx, logs } = context();

    expect(
      await execute(ctx, "getUser", { payload: { id: "anyone" } }),
    ).toEqual({ outcome: "ok", data: { id: "mock-user", tags: ["a"] } });
    expect(logs).toEqual([["Answered from fixtures", { fixture: "default" }]]);
  });

  it("answers with the first case that matches, and reports its meta", async () => {
    const { ctx, meta, logs } = context();

    expect(
      await execute(ctx, "getUser", {
        payload: { id: "mock-alice", tags: ["x", "y"] },
      }),
    ).toEqual({ outcome: "ok", data: { id: "mock-alice" } });
    expect(meta).toEqual([["requestId", "mock-request-alice"]]);
    expect(logs).toEqual([
      ["Answered from fixtures", { fixture: "case", case: 1 }],
    ]);
  });

  it("raises a case's error as the driver would, with its meta reported first", async () => {
    const { ctx, meta } = context();

    const failure: unknown = await execute(ctx, "getUser", {
      payload: { id: "mock-missing" },
    }).catch((error: unknown) => error);

    assert.instanceOf(failure, GatewayError);
    expect(failure.code).toBe("NOT_FOUND");
    expect(meta).toEqual([["requestId", "mock-request-404"]]);
  });

  it("answers with a copy, so changing one answer leaves the next alone", async () => {
    const first = await execute(context().ctx, "getUser", {});
    assert.isTrue(
      typeof first.data === "object" && first.data !== null,
      "an object",
    );
    (first.data as { id: string }).id = "changed";

    expect((await execute(context().ctx, "getUser", {})).data).toEqual({
      id: "mock-user",
      tags: ["a"],
    });
  });

  it("answers null data as it is written", async () => {
    expect(await execute(context().ctx, "deleteUser", {})).toEqual({
      outcome: "no_content",
      data: null,
    });
  });

  it("answers with the caller's own claims where the data refers to them", async () => {
    expect(await execute(context().ctx, "getMe", {})).toEqual({
      outcome: "ok",
      data: {
        id: "mock-pairwise-id",
        devices: [{ pushId: "mock-push-id", kind: "phone" }],
      },
    });
  });

  it("fails as a bug for a reference that names no claim", async () => {
    const failure: unknown = await execute(
      context().ctx,
      "getBroken",
      {},
    ).catch((error: unknown) => error);

    assert.instanceOf(failure, GatewayError);
    expect(failure.code).toBe("INTERNAL");
  });

  it("answers as the caller chose, over a case the input matches", async () => {
    const { ctx, meta, logs } = context();
    const missing = { payload: { id: "mock-missing" } };

    expect(
      await execute(ctx, "getUser", missing, { getUser: "mock-renamed" }),
    ).toEqual({ outcome: "ok", data: { id: "mock-pairwise-id" } });
    expect(meta).toEqual([["requestId", "mock-request-renamed"]]);
    expect(logs).toEqual([
      ["Answered from fixtures", { fixture: "chosen", answer: "mock-renamed" }],
    ]);
  });

  it("raises an error the caller chose, by its code or by the name of one", async () => {
    const failure = (getUser: string) =>
      execute(context().ctx, "getUser", {}, { getUser }).catch(
        (error: unknown) => error,
      );

    // No fixture of the operation's gives this code.
    expect(await failure("UPSTREAM_TIMEOUT")).toMatchObject({
      code: "UPSTREAM_TIMEOUT",
    });
    expect(await failure("mock-busy")).toMatchObject({ code: "RATE_LIMITED" });
  });

  it("answers an operation the caller chose nothing for as it always does", async () => {
    expect(
      await execute(context().ctx, "deleteUser", {}, { getUser: "NOT_FOUND" }),
    ).toEqual({ outcome: "no_content", data: null });
  });

  it.each<[string, ChosenAnswers]>([
    ["a name the operation's fixture doesn't hold", { getUser: "mock-other" }],
    ["a code no fixture may give", { getUser: "INVALID_INPUT" }],
    ["a name every object inherits", { getUser: "constructor" }],
    ["an operation the gateway doesn't have", { getOther: "NOT_FOUND" }],
    ["an operation every object inherits", { toString: "NOT_FOUND" }],
    ["another operation's answer", { deleteUser: "mock-renamed" }],
  ])("refuses a choice of %s, whatever is called", async (_case, chosen) => {
    const { ctx, logs } = context();
    const failure: unknown = await execute(ctx, "getUser", {}, chosen).catch(
      (error: unknown) => error,
    );

    assert.instanceOf(failure, GatewayError);
    expect(failure.code).toBe("UNAUTHENTICATED");
    expect(logs).toEqual([]);
  });

  it("fails as a bug for an operation with no fixture", async () => {
    const failure: unknown = await execute(context().ctx, "toString", {}).catch(
      (error: unknown) => error,
    );

    assert.instanceOf(failure, GatewayError);
    expect(failure.code).toBe("INTERNAL");
  });
});
