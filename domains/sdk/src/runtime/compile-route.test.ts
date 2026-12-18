import { describe, expect, it } from "vitest";
import { z } from "zod";

import type { DomainGatewayMap } from "./compile-route.ts";
import { compileRoute, operationProblems } from "./compile-route.ts";

const handler = () => ({ status: 204 });

const responses = { 204: null };

// A client as a client package makes one, and an object whose `toString` is inherited.
const gateways: DomainGatewayMap = new Map([
  ["store", { gatewayId: "store", client: { ping: () => Promise.resolve() } }],
]);

describe("compileRoute", () => {
  it.each([
    [
      "an invalid key",
      "GET todos",
      { handler, responses },
      'routes["GET todos"]: invalid route key',
    ],
    [
      "a handler that is not a function",
      "GET /v1/todos",
      { handler: {}, responses },
      'routes["GET /v1/todos"]: handler is not a function',
    ],
    [
      "a path parameter it cannot read",
      "GET /v1/todos/{id}",
      { handler, params: z.object({ id: z.date() }), responses },
      'routes["GET /v1/todos/{id}"]: failed to read path parameters',
    ],
  ])("throws for %s", (_case, key, route, message) => {
    expect(() => compileRoute(key, route)).toThrow(new TypeError(message));
  });

  it("throws for a call that names no operation of a declared gateway", () => {
    expect(() =>
      compileRoute("GET /v1/todos", {
        call: "store.ping",
        responses: { 200: null },
      }),
    ).toThrow(
      new TypeError(
        'routes["GET /v1/todos"]: call names no gateway\'s operation',
      ),
    );
  });

  it("compiles a call route, marked with its gateway's id and its operation", () => {
    const route = compileRoute(
      "GET /v1/a",
      { call: "store.ping", responses: { 200: null } },
      gateways,
    );

    expect(route.call).toEqual({ gateway: "store", operation: "ping" });
  });
});

describe("operationProblems", () => {
  it("finds each operation by an own property of its gateway's client", () => {
    expect(
      operationProblems(
        {
          "GET /v1/a": { call: "store.ping", responses: { 200: null } },
          "GET /v1/b": { call: "store.pong", responses: { 200: null } },
          "GET /v1/c": { call: "store.toString", responses: { 200: null } },
          "GET /v1/d": { handler, responses },
        },
        gateways,
      ),
    ).toEqual([
      'routes["GET /v1/b"].call: operation "pong" not found, gateway "store" has no such operation',
      'routes["GET /v1/c"].call: operation "toString" not found, gateway "store" has no such operation',
    ]);
  });
});
