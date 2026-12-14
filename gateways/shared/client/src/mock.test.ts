import type { EnvelopeResponse } from "@repo/gateway-core";
import { assert, describe, expect, expectTypeOf, it, vi } from "vitest";

import type { GatewayClient } from "./client.ts";
import type { SettledCall } from "./context.ts";
import { withCallerContext } from "./context.ts";
import { GatewayInvocationError } from "./invocation.ts";
import { createMockGatewayClient, type InProcessGateway } from "./mock.ts";

// The shape a generated contract's `Operations` has.
interface Operations {
  readonly getUser: {
    readonly input: { readonly id: string };
    readonly response:
      | { readonly ok: false; readonly error: { readonly code: string } }
      | {
          readonly ok: true;
          readonly outcome: "ok";
          readonly data: { readonly name: string };
        };
  };
  readonly createUser: {
    readonly input: Record<string, never>;
    readonly response:
      | { readonly ok: false; readonly error: { readonly code: string } }
      | {
          readonly ok: true;
          readonly outcome: "no_content";
          readonly data: null;
        };
  };
}

const OK: EnvelopeResponse = { ok: true, outcome: "ok", data: { name: "Ada" } };

function mocked(gateway: InProcessGateway = () => Promise.resolve(OK)) {
  const spy = vi.fn<InProcessGateway>(gateway);
  const client = createMockGatewayClient<Operations>(
    "fixture",
    ["getUser", "createUser"],
    spy,
  );
  return { client, gateway: spy };
}

// A call as a handler makes it, inside its caller's context.
const called = <T>(fn: () => T, token = "caller-token"): T =>
  withCallerContext({ deadline: Date.now() + 60_000, secure: { token } }, fn);

async function failure(promise: Promise<unknown>) {
  const error: unknown = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  assert.instanceOf(error, GatewayInvocationError);
  return error;
}

describe("createMockGatewayClient", () => {
  it("is typed as the gateway's own client", () => {
    const { client } = mocked();

    expectTypeOf(client).toEqualTypeOf<GatewayClient<Operations>>();
  });

  it("refuses an id no gateway can have, as it is created", () => {
    expect(() =>
      createMockGatewayClient<Operations>("Not An Id", ["getUser"], () =>
        Promise.resolve(OK),
      ),
    ).toThrow();
  });

  it("sends the gateway's handler the envelope the gateway is sent, and gives back its answer", async () => {
    const { client, gateway } = mocked();

    const response = await called(() => client.getUser({ id: "user-1" }));

    expect(response).toEqual(OK);
    expect(gateway.mock.calls[0]?.[0]).toStrictEqual({
      operation: "getUser",
      input: { id: "user-1" },
      secure: { token: "caller-token" },
    });
  });

  it("tells the handler how long the caller has left", async () => {
    const { client, gateway } = mocked();

    await called(() => client.getUser({ id: "user-1" }));

    const remaining = gateway.mock.calls[0]?.[1].deadline.remainingMs();
    expect(remaining).toBeGreaterThan(59_000);
    expect(remaining).toBeLessThanOrEqual(60_000);
  });

  it("sends the call's IDs beside the envelope, and reports the settled call, as the client does", async () => {
    const { client, gateway } = mocked();
    const traceId = "1-5759e988-bd862e3fe1be46a994272793";
    const settled: SettledCall[] = [];

    await withCallerContext(
      {
        deadline: Date.now() + 60_000,
        traceId,
        onCallSettled: (call) => settled.push(call),
      },
      () => client.getUser({ id: "user-1" }),
    );

    const ids = gateway.mock.calls[0]?.[1].clientContext.custom;
    expect(ids).toStrictEqual({
      traceId,
      callId: expect.any(String) as unknown,
    });
    expect(settled).toEqual([
      expect.objectContaining({
        gateway: "fixture",
        operation: "getUser",
        callId: ids?.callId,
        result: { outcome: "ok" },
      }),
    ]);
  });

  it("sends an input left out as the empty object it stands for", async () => {
    const { client, gateway } = mocked();

    await called(() => client.createUser());

    expect(gateway.mock.calls[0]?.[0]).toMatchObject({ input: {} });
  });

  it("sends no token for a caller context without one, as the client does", async () => {
    const { client, gateway } = mocked();

    await withCallerContext({ deadline: Date.now() + 60_000 }, () =>
      client.getUser({ id: "user-1" }),
    );

    expect(gateway.mock.calls[0]?.[0]).toStrictEqual({
      operation: "getUser",
      input: { id: "user-1" },
    });
  });

  it("sends the input as JSON carries it to the gateway", async () => {
    const { client, gateway } = mocked();
    const input = {
      id: "user-1",
      at: new Date("2026-12-09T12:00:00Z"),
      gone: undefined,
    };

    await called(() => client.getUser(input as never));

    expect(gateway.mock.calls[0]?.[0]).toMatchObject({
      input: { id: "user-1", at: "2026-12-09T12:00:00.000Z" },
    });
    expect(gateway.mock.calls[0]?.[0]).not.toHaveProperty("input.gone");
  });

  it("gives back the envelope's own fields, as the client reads the gateway's", async () => {
    const { client } = mocked(() =>
      Promise.resolve({
        ok: false,
        error: { code: "NOT_FOUND" },
        meta: { requestId: "req-1" },
        extra: "left out",
      } as EnvelopeResponse),
    );

    const response = await called(() => client.getUser({ id: "user-1" }));

    expect(response).toStrictEqual({
      ok: false,
      error: { code: "NOT_FOUND" },
      meta: { requestId: "req-1" },
    });
  });

  it("gives each call a copy, so changing one answer changes no other", async () => {
    const data = { name: "Ada" };
    const { client } = mocked(() =>
      Promise.resolve({ ok: true, outcome: "ok", data }),
    );

    const first = await called(() => client.getUser({ id: "user-1" }));
    assert.isTrue(first.ok);
    (first.data as { name: string }).name = "changed";

    expect(data.name).toBe("Ada");
  });

  it("refuses an answer that isn't a response envelope, as the client does", async () => {
    const { client } = mocked(() =>
      Promise.resolve({ ok: "yes" } as unknown as EnvelopeResponse),
    );

    const error = await failure(called(() => client.getUser({ id: "user-1" })));

    expect(error.reason).toBe("invalid_response");
    expect(error.gateway).toBe("fixture");
    expect(error.operation).toBe("getUser");
  });

  it("refuses a call outside a caller context, and sends the handler nothing", async () => {
    const { client, gateway } = mocked();

    await expect(client.getUser({ id: "user-1" })).rejects.toThrow(
      /withCallerContext/,
    );
    expect(gateway).not.toHaveBeenCalled();
  });

  it("refuses a call whose deadline has passed, as timed out", async () => {
    const { client, gateway } = mocked();

    const error = await failure(
      withCallerContext({ deadline: Date.now() - 1 }, () =>
        client.getUser({ id: "user-1" }),
      ),
    );

    expect(error.reason).toBe("timed_out");
    expect(gateway).not.toHaveBeenCalled();
  });

  it("refuses a call whose signal has already stopped the wait, as aborted", async () => {
    const { client, gateway } = mocked();

    const error = await failure(
      called(() =>
        client.getUser({ id: "user-1" }, { signal: AbortSignal.abort() }),
      ),
    );

    expect(error.reason).toBe("aborted");
    expect(gateway).not.toHaveBeenCalled();
  });

  it("stops waiting for a handler when the caller's signal stops the wait, as aborted", async () => {
    const { client } = mocked(() => new Promise(() => undefined));
    const controller = new AbortController();

    const pending = failure(
      called(() =>
        client.getUser({ id: "user-1" }, { signal: controller.signal }),
      ),
    );
    controller.abort();

    expect((await pending).reason).toBe("aborted");
  });

  it("stops waiting for a handler when the caller's deadline passes, as timed out", async () => {
    const { client } = mocked(() => new Promise(() => undefined));

    const error = await failure(
      withCallerContext({ deadline: Date.now() + 20 }, () =>
        client.getUser({ id: "user-1" }),
      ),
    );

    expect(error.reason).toBe("timed_out");
  });
});
