import type { InvocationFailure } from "@govuk-once/flex-gateway-client";
import { GatewayInvocationError } from "@govuk-once/flex-gateway-client";
import type { SettledCall } from "@govuk-once/flex-gateway-client/caller";
import * as callerModule from "@govuk-once/flex-gateway-client/caller";
import {
  CALLER_TOKEN_HEADER,
  CORRELATION_ID_HEADER,
  UNSEALED_HEADER,
} from "@repo/platform-contract/headers";
import { sortedNames } from "@repo/utils/sorted-names";
import type { Logger } from "pino";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import type { LogLine } from "../../test/fixtures/captured-logs.ts";
import { captureLogs } from "../../test/fixtures/captured-logs.ts";
import domain from "../../test/fixtures/domain.ts";
import type { NoticesCall } from "../../test/fixtures/notices.ts";
import { NOTICE, noticesGateway } from "../../test/fixtures/notices.ts";
import { TodoParamsSchema, TodoSchema } from "../../test/fixtures/schemas.ts";
import {
  createTestClient,
  unsignedCallerToken,
} from "../../test/fixtures/test-client.ts";
import { DomainConfigError } from "../check-domain.ts";
import { toAppRequest } from "../testing/app-request.ts";
import type { DomainConfig, RouteConfig } from "../types.ts";
import type { AppRequest } from "./app.ts";
import { createApp } from "./app.ts";
import type { LogLevel } from "./logging.ts";
import { REDACTED } from "./logging.ts";
import type {
  DomainEvent,
  DomainEventName,
  InputRefusal,
} from "./telemetry.ts";

type CallerModule = typeof callerModule;

vi.mock("@govuk-once/flex-gateway-client/caller", async (importOriginal) => {
  const actual = await importOriginal<CallerModule>();

  return { ...actual, withCallerContext: vi.fn(actual.withCallerContext) };
});

const SECRET = "SYNTHETIC_SECRET";

const TRACE_ID = "1-5759e988-bd862e3fe1be46a994272793";

const TEST_ROUTE = "GET /v1/test";

const LOG_LEVELS: Readonly<Record<LogLevel, number>> = {
  info: 30,
  warn: 40,
  error: 50,
};

const TODO = { id: "1", title: "Renew", done: false };

// A domain of one route, so a test's handler is written where it is used.
function domainWithHandler(
  handler: object,
  responses: RouteConfig["responses"],
  { key = TEST_ROUTE, ...route }: Partial<RouteConfig> & { key?: string } = {},
): DomainConfig {
  return {
    name: "domain-a",
    routes: { [key]: { ...route, handler, responses } },
  };
}

// The global timer, which fake timers replace: the one in `node:timers/promises` is left real.
function wait(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

// What `pending` answers, with the fake clock moved on until it does. It moves only when told to, so
// a busy machine cannot take a deadline's time, and in steps, since the app may not have started
// when the first is taken.
async function settled(pending: Promise<Response>): Promise<Response> {
  let done = false;

  const finished = pending.finally(() => {
    done = true;
  });

  while (!done) await vi.advanceTimersByTimeAsync(10);

  return finished;
}

// A secret sent in a request or returned by a handler never reaches the SDK's own line.
function expectNotLogged(lines: readonly LogLine[], value: string): void {
  expect(JSON.stringify(lines)).not.toContain(value);
}

function telemetry(
  event: DomainEventName,
  details: object = {},
): { telemetry: object } {
  return {
    telemetry: {
      event,
      details: expect.objectContaining(details) as object,
    },
  };
}

// For a test that calls the app itself, with a context or a request the client cannot give it.
function signedRequest(path: string): Promise<AppRequest> {
  return toAppRequest(
    new Request(`https://domain.example${path}`, {
      headers: {
        [CALLER_TOKEN_HEADER]: unsignedCallerToken(),
      },
    }),
  );
}

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("createApp", () => {
  it("refuses a configuration that never passed through defineDomain, as it loads", () => {
    const unchecked: DomainConfig = {
      name: "Domain_A",
      routes: { [TEST_ROUTE]: { handler: () => undefined, responses: {} } },
    };

    expect(() => createTestClient(unchecked)).toThrow(DomainConfigError);
  });

  it("answers a route with its handler's body, as its schema writes it, and logs it at info", async () => {
    const client = createTestClient(
      domainWithHandler(
        () => ({ status: 200, body: { ...TODO, extra: SECRET } }),
        { 200: TodoSchema },
      ),
    );

    const response = await client.get("/v1/test");

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(response.headers.get("x-rejected-by")).toBeNull();
    expect(await response.json()).toEqual(TODO);
    expect(client.lines).toEqual([
      expect.objectContaining({
        level: 30,
        name: "domain-a",
        msg: "request: answered by its route",
        route: TEST_ROUTE,
        telemetry: {
          event: "domain_request_answered",
          details: {
            status: 200,
            durationMs: expect.any(Number) as number,
            coldStart: true,
          },
        },
      }),
    ]);
    expectNotLogged(client.lines, SECRET);
  });

  it("writes the outcome only under telemetry, with the cold start each request's context gives", async () => {
    const client = createTestClient(domain);

    await client.get("/v1/todos");
    await client.get("/v1/nothing");

    expect(client.lines).toEqual([
      expect.objectContaining(
        telemetry("domain_request_answered", { coldStart: true }),
      ),
      expect.objectContaining(
        telemetry("domain_route_unknown", { coldStart: false }),
      ),
    ]);

    for (const line of client.lines) {
      for (const field of ["status", "durationMs", "coldStart"]) {
        expect(line).not.toHaveProperty(field);
      }
    }
  });

  it("writes the caller token's Frontdoor request ID on every line, before routing too", async () => {
    const frontdoorRequestId = "Gx3kq8VbN2mZpQ7rT1sYwA==";

    const client = createTestClient(
      domainWithHandler(
        ({ log }: { log: Logger }) => {
          log.info("handler line");

          return { status: 204 };
        },
        { 204: null },
      ),
    );

    const headers = {
      [CALLER_TOKEN_HEADER]: unsignedCallerToken({
        pairwiseId: "user-a",
        pushId: "push-a",
        jti: frontdoorRequestId,
      }),
    };

    await client.fetch(
      new Request("https://domain.example/v1/test", { headers }),
    );
    await client.fetch(
      new Request("https://domain.example/v1/nothing", { headers }),
    );

    expect(client.lines).toEqual([
      expect.objectContaining({ frontdoorRequestId, msg: "handler line" }),
      expect.objectContaining({
        frontdoorRequestId,
        msg: "request: answered by its route",
      }),
      expect.objectContaining({
        frontdoorRequestId,
        msg: "route: none matches the path",
      }),
    ]);
  });

  it("answers a null body status with no body", async () => {
    const client = createTestClient(domain);

    const response = await client.delete("/v1/todos/1");

    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");
    expect(response.headers.get("content-type")).toBeNull();
  });

  it("makes each gateway's client once, and gives every handler that client by its name", async () => {
    const store = { ping: () => Promise.resolve("pong") };
    const createStore = Object.assign(
      vi.fn(() => store),
      { gatewayId: "store" },
    );
    const handler = vi.fn((_context: object) => ({ status: 204 as const }));
    const client = createTestClient({
      name: "domain-a",
      gateways: { store: createStore },
      routes: { "GET /v1/ping": { handler, responses: { 204: null } } },
    });

    await client.get("/v1/ping");
    await client.get("/v1/ping");

    expect(createStore).toHaveBeenCalledOnce();
    expect(handler).toHaveBeenCalledTimes(2);
    for (const [context] of handler.mock.calls) {
      expect(context).toHaveProperty("gateways.store", store);
    }
  });

  it("gives the handler its declared parts, a signal and a log, and runs it in the caller's context", async () => {
    const handler = vi.fn((_context: Record<string, unknown>) => ({
      status: 204,
    }));

    const client = createTestClient(
      domainWithHandler(
        handler,
        { 204: null },
        { key: "GET /v1/todos/{id}", params: TodoParamsSchema },
      ),
      {
        caller: { pairwiseId: "user-a", pushId: "push-a" },
        remainingTimeMs: 5_000,
      },
    );

    const before = Date.now();

    await client.get("/v1/todos/1");

    const [[context] = []] = handler.mock.calls;

    assert.isDefined(context);

    expect(sortedNames(Object.keys(context))).toEqual([
      "gateways",
      "log",
      "params",
      "signal",
    ]);
    expect(context).toMatchObject({ params: { id: "1" } });

    const [[callerContext] = []] = vi.mocked(callerModule.withCallerContext)
      .mock.calls;

    assert.isDefined(callerContext);

    expect(callerContext.secure?.token).toBe(
      unsignedCallerToken({ pairwiseId: "user-a", pushId: "push-a" }),
    );
    expect(callerContext.deadline).toBeGreaterThanOrEqual(before + 4_500);
    expect(callerContext.deadline).toBeLessThanOrEqual(Date.now() + 4_500);
  });

  it("runs the handler in the context of the mocks its caller chose", async () => {
    const client = createTestClient(
      domainWithHandler(() => ({ status: 204 }), { 204: null }),
      {
        caller: {
          pairwiseId: "user-a",
          pushId: "push-a",
          mockGateways: ["udp"],
        },
      },
    );

    await client.get("/v1/test");

    const [callerContext] =
      vi.mocked(callerModule.withCallerContext).mock.lastCall ?? [];

    assert.isDefined(callerContext);

    expect(callerContext.mockGateways).toEqual(["udp"]);
  });

  it("reads query and path values by their declared types", async () => {
    const client = createTestClient(
      domainWithHandler(
        ({ params, query }: { params: object; query: object }) => ({
          status: 200,
          body: { ...params, ...query },
        }),
        { 200: z.object({ id: z.number(), done: z.boolean() }) },
        {
          key: "GET /v1/todos/{id}",
          params: z.object({ id: z.number() }),
          query: z.strictObject({ done: z.boolean() }),
        },
      ),
    );

    const response = await client.get("/v1/todos/7?done=true");

    const refused = await client.get("/v1/todos/seven?done=true");

    expect(await response.json()).toEqual({ id: 7, done: true });
    expect(refused.status).toBe(400);
    expect(client.lines).toEqual([
      expect.objectContaining({ msg: "request: answered by its route" }),
      expect.objectContaining({
        level: 40,
        msg: "params: refused, rejected by its schema",
        ...telemetry("domain_input_rejected", {
          part: "params",
          reason: "invalid",
        }),
      }),
    ]);
  });

  describe("an unsealed value", () => {
    // The header as the Frontdoor sends it: the value's bytes, as unpadded base64url.
    function unsealed(value: string | Uint8Array): string {
      return Buffer.from(value).toString("base64url");
    }

    function withUnsealed(header: string): Request {
      return new Request(`https://domain.example${TEST_ROUTE.slice(4)}`, {
        headers: { [UNSEALED_HEADER]: header },
      });
    }

    function echo({ unsealed: value }: { unsealed: unknown }) {
      return { status: 200, body: { value } };
    }

    it("read as JSON is given to the handler as its schema outputs it, its objects open", async () => {
      const handler = vi.fn(echo);

      const client = createTestClient(
        domainWithHandler(
          handler,
          { 200: z.object({ value: z.unknown() }) },
          { sealed: { json: z.object({ linkId: z.string() }) } },
        ),
      );

      const response = await client.fetch(
        withUnsealed(unsealed(JSON.stringify({ linkId: "a", added: 1 }))),
      );

      expect(await response.json()).toEqual({ value: { linkId: "a" } });

      const [[context] = []] = handler.mock.calls;

      assert.isDefined(context);

      expect(sortedNames(Object.keys(context))).toEqual([
        "gateways",
        "log",
        "signal",
        "unsealed",
      ]);
    });

    it("read as text is given to the handler as it was sealed", async () => {
      const client = createTestClient(
        domainWithHandler(
          echo,
          { 200: z.object({ value: z.string() }) },
          { sealed: { text: z.string() } },
        ),
      );

      const response = await client.fetch(withUnsealed(unsealed("ID 1 ✓")));

      expect(await response.json()).toEqual({ value: "ID 1 ✓" });
    });

    describe("refuses", () => {
      const json = { sealed: { json: z.strictObject({ linkId: z.string() }) } };

      it.each<
        [string, Partial<RouteConfig>, string | undefined, string, InputRefusal]
      >([
        [
          "one on a route without one",
          {},
          unsealed(SECRET),
          "unsealed: refused, not declared by the route",
          "undeclared",
        ],
        [
          "a missing one",
          json,
          undefined,
          "unsealed: refused, missing",
          "missing",
        ],
        [
          "one that is not UTF-8",
          { sealed: { text: z.string() } },
          unsealed(new Uint8Array([0xff, 0xfe, 0x41])),
          "unsealed: refused, not UTF-8 text",
          "not_text",
        ],
        [
          "one that is not JSON, on a route that reads JSON",
          json,
          unsealed(SECRET),
          "unsealed: refused, malformed JSON",
          "malformed",
        ],
        [
          "one holding a __proto__ key",
          json,
          unsealed(`{"linkId":"a","__proto__":{"secret":"${SECRET}"}}`),
          "unsealed: refused, holds a __proto__ key",
          "proto_key",
        ],
        [
          "one its schema refuses",
          json,
          unsealed(JSON.stringify({ linkId: "a", secret: SECRET })),
          "unsealed: refused, rejected by its schema",
          "invalid",
        ],
      ])(
        "%s with a 400, and no handler runs",
        async (_case, route, header, msg, reason) => {
          const handler = vi.fn(() => ({ status: 204 }));

          const client = createTestClient(
            domainWithHandler(handler, { 204: null }, route),
          );

          const response = await client.fetch(
            header === undefined
              ? new Request(`https://domain.example${TEST_ROUTE.slice(4)}`)
              : withUnsealed(header),
          );

          expect(handler).not.toHaveBeenCalled();
          expect(response.status).toBe(400);
          expect(client.lines).toEqual([
            expect.objectContaining({
              level: 40,
              msg,
              ...telemetry("domain_input_rejected", {
                status: 400,
                part: "unsealed",
                reason,
              }),
            }),
          ]);
          expectNotLogged(client.lines, SECRET);
        },
      );
    });

    // Only the Frontdoor sets the header, so one it could not have written is the platform's fault.
    it("in a header that is not base64url is a 500, logged without it", async () => {
      const handler = vi.fn(() => ({ status: 204 }));

      const client = createTestClient(
        domainWithHandler(
          handler,
          { 204: null },
          {
            sealed: { text: z.string() },
          },
        ),
      );

      const response = await client.fetch(withUnsealed(`${SECRET}=`));

      expect(handler).not.toHaveBeenCalled();
      expect(response.status).toBe(500);
      expect(client.lines).toEqual([
        expect.objectContaining({
          level: 40,
          msg: "unsealed: failed to read its header",
          ...telemetry("domain_unsealed_unreadable", { status: 500 }),
        }),
      ]);
      expectNotLogged(client.lines, SECRET);
    });
  });

  it("sends back a trace ID of the Frontdoor's form, and logs it", async () => {
    const client = createTestClient(domain);

    const response = await client.fetch(
      new Request("https://domain.example/v1/todos/1", {
        headers: { [CORRELATION_ID_HEADER]: TRACE_ID },
      }),
    );

    expect(response.headers.get(CORRELATION_ID_HEADER)).toBe(TRACE_ID);
    expect(client.lines[0]).toMatchObject({ traceId: TRACE_ID });

    const other = await client.fetch(
      new Request("https://domain.example/v1/todos/1", {
        headers: { [CORRELATION_ID_HEADER]: SECRET },
      }),
    );

    expect(other.headers.get(CORRELATION_ID_HEADER)).toBeNull();
    expect(client.lines[1]).not.toHaveProperty("traceId");
  });

  describe("refuses", () => {
    const JSON_HEADERS = { "content-type": "application/json" };

    it.each<[string, Request, number, string, DomainEvent]>([
      [
        "an unknown path",
        new Request("https://domain.example/v1/nothing"),
        404,
        "route: none matches the path",
        { event: "domain_route_unknown", details: {} },
      ],
      [
        "a method the path does not take",
        new Request("https://domain.example/v1/todos", { method: "PUT" }),
        405,
        "route: none for the method on this path",
        { event: "domain_method_rejected", details: {} },
      ],
      [
        "an invalid query",
        new Request("https://domain.example/v1/todos?done=maybe"),
        400,
        "query: refused, rejected by its schema",
        {
          event: "domain_input_rejected",
          details: { part: "query", reason: "invalid" },
        },
      ],
      [
        "a query on a route without one",
        new Request("https://domain.example/v1/todos/1?done=true"),
        400,
        "query: refused, not declared by the route",
        {
          event: "domain_input_rejected",
          details: { part: "query", reason: "undeclared" },
        },
      ],
      [
        "a path that is not plain",
        new Request("https://domain.example/v1/todos/a%2Fb"),
        400,
        "request: refused, its path is not plain",
        { event: "domain_path_rejected", details: {} },
      ],
      [
        "a path parameter that does not decode",
        new Request("https://domain.example/v1/todos/%E0%A4%A"),
        400,
        "params: refused, does not decode to one segment",
        {
          event: "domain_input_rejected",
          details: { part: "params", reason: "not_one_segment" },
        },
      ],
      [
        "a body on a route without one",
        new Request("https://domain.example/v1/todos/1", {
          method: "DELETE",
          body: "{}",
        }),
        400,
        "body: refused, not declared by the route",
        {
          event: "domain_input_rejected",
          details: { part: "body", reason: "undeclared" },
        },
      ],
      [
        "a missing body",
        new Request("https://domain.example/v1/todos", { method: "POST" }),
        400,
        "body: refused, missing",
        {
          event: "domain_input_rejected",
          details: { part: "body", reason: "missing" },
        },
      ],
      [
        "a body without a content type",
        new Request("https://domain.example/v1/todos", {
          method: "POST",
          body: new Blob([JSON.stringify({ title: "Renew" })]),
        }),
        415,
        "body: refused, content type is not JSON",
        {
          event: "domain_input_rejected",
          details: { part: "body", reason: "content_type" },
        },
      ],
      [
        "a body that does not parse",
        new Request("https://domain.example/v1/todos", {
          method: "POST",
          headers: JSON_HEADERS,
          body: "{",
        }),
        400,
        "body: refused, malformed JSON",
        {
          event: "domain_input_rejected",
          details: { part: "body", reason: "malformed" },
        },
      ],
      [
        "a body nested too deeply",
        new Request("https://domain.example/v1/todos", {
          method: "POST",
          headers: JSON_HEADERS,
          body: `${"[".repeat(65)}${"]".repeat(65)}`,
        }),
        400,
        "body: refused, nested too deeply",
        {
          event: "domain_input_rejected",
          details: { part: "body", reason: "too_deep" },
        },
      ],
      [
        "a body holding a __proto__ key",
        new Request("https://domain.example/v1/todos", {
          method: "POST",
          headers: JSON_HEADERS,
          body: `{"title":"Renew","__proto__":{"secret":"${SECRET}"}}`,
        }),
        400,
        "body: refused, holds a __proto__ key",
        {
          event: "domain_input_rejected",
          details: { part: "body", reason: "proto_key" },
        },
      ],
      [
        "a body its schema refuses",
        new Request("https://domain.example/v1/todos", {
          method: "POST",
          headers: JSON_HEADERS,
          body: JSON.stringify({ title: "Renew", secret: SECRET }),
        }),
        400,
        "body: refused, rejected by its schema",
        {
          event: "domain_input_rejected",
          details: { part: "body", reason: "invalid" },
        },
      ],
    ])(
      "%s, in the platform's body, and logs it at warn",
      async (_case, request, status, msg, { event, details }) => {
        const client = createTestClient(domain);

        const response = await client.fetch(request);

        expect(response.status).toBe(status);
        expect(response.headers.get("x-rejected-by")).toBe("domain");
        expect(response.headers.get("content-type")).toBe("application/json");
        expect(await response.json()).toEqual({
          message: expect.any(String) as string,
          type: "client_error",
        });
        expect(client.lines).toEqual([
          expect.objectContaining({
            level: 40,
            msg,
            ...telemetry(event, { ...details, status }),
          }),
        ]);
        expectNotLogged(client.lines, SECRET);
      },
    );

    // Read before the path, so a request without one learns nothing of which paths are refused.
    it("a request with no caller token before one whose path is not plain", async () => {
      const { lines, destination } = captureLogs();

      const signed = await signedRequest("/v1/todos");

      const request: AppRequest = {
        ...signed,
        headers: new Map(),
        path: "/..",
      };

      const app = createApp(domain, { destination });

      const response = await app.handle(() => request, {
        remainingTimeMs: 10_000,
        coldStart: false,
      });

      expect(response.status).toBe(500);
      expect(lines).toMatchObject([
        { msg: "caller: failed to read caller token" },
      ]);
    });

    it.each([
      "",
      "/",
      "v1/todos",
      "//evil/v1/todos",
      "https://evil.example/v1/todos",
      "/v1//todos",
      "/v1/todos/",
      "/v1/todos/..",
      "/v1/./todos",
      "/v1/admin/../todos",
      "/v1\\todos",
      "/v1/todos/%2e%2e",
      "/v1/todos/a%5cb",
    ])("the path %j, which could be read as another", async (path) => {
      const { lines, destination } = captureLogs();

      const signed = await signedRequest("/v1/todos");

      const app = createApp(domain, { destination });

      const response = await app.handle(() => ({ ...signed, path }), {
        remainingTimeMs: 10_000,
        coldStart: false,
      });

      expect(response.status).toBe(400);
      expect(lines).toMatchObject([
        { msg: "request: refused, its path is not plain" },
      ]);
    });

    it("lists the path's methods in Allow", async () => {
      const client = createTestClient(domain);

      const response = await client.put("/v1/todos/1");

      expect(response.headers.get("allow")).toBe("GET, PATCH, DELETE");
    });

    it("accepts an empty body on a route without one", async () => {
      const client = createTestClient(domain);

      const response = await client.fetch(
        new Request("https://domain.example/v1/todos/1", {
          method: "DELETE",
          headers: JSON_HEADERS,
          body: "",
        }),
      );

      expect(response.status).toBe(204);
    });

    it.each([
      ["no caller token", ""],
      ["an unreadable caller token", "not-a-token"],
    ])("a request with %s, on every path, as a 500", async (_case, token) => {
      const client = createTestClient(domain);

      for (const path of ["/v1/todos/1", "/v1/nothing"]) {
        // The client adds a token unless the request has one, so an empty one stands for none.
        const response = await client.fetch(
          new Request(`https://domain.example${path}`, {
            headers: { [CALLER_TOKEN_HEADER]: token },
          }),
        );

        expect(response.status).toBe(500);
        expect(await response.json()).toEqual({
          message: "Internal server error",
          type: "server_error",
        });
      }

      const line: unknown = expect.objectContaining({
        level: 40,
        msg: "caller: failed to read caller token",
        ...telemetry("domain_caller_token_unreadable", { status: 500 }),
      });

      expect(client.lines).toEqual([line, line]);
      expect(client.lines[0]).not.toHaveProperty("route");
    });
  });

  describe("a handler's answer", () => {
    it("of a server error is sent in the platform's body, as the handler's, and logged at warn", async () => {
      const client = createTestClient(
        domainWithHandler(() => ({ status: 503 }), { 200: TodoSchema }),
      );

      const response = await client.get("/v1/test");

      expect(response.status).toBe(503);
      expect(response.headers.get("x-rejected-by")).toBeNull();
      expect(await response.json()).toEqual({
        message: "Service unavailable",
        type: "server_error",
      });
      expect(client.lines).toEqual([
        expect.objectContaining({
          level: 40,
          msg: "handler: returned a server error",
          ...telemetry("domain_request_server_error", { status: 503 }),
        }),
      ]);
    });

    it("of a gateway's error its route declares null is sent with no body, and logged at info", async () => {
      const client = createTestClient(
        domainWithHandler(() => ({ ok: false, error: { code: "NOT_FOUND" } }), {
          200: TodoSchema,
          404: null,
        }),
      );

      const response = await client.get("/v1/test");

      expect(response.status).toBe(404);
      expect(response.headers.get("x-rejected-by")).toBeNull();
      expect(await response.text()).toBe("");
      expect(client.lines).toEqual([
        expect.objectContaining({
          level: 30,
          msg: "request: answered by its route",
          ...telemetry("domain_request_answered", { status: 404 }),
        }),
      ]);
    });

    it("of any other gateway error is a server error in the platform's body, as the handler's, and logged at warn without the code", async () => {
      const client = createTestClient(
        domainWithHandler(
          () => ({ ok: false, error: { code: "UPSTREAM_UNAVAILABLE" } }),
          { 200: TodoSchema },
        ),
      );

      const response = await client.get("/v1/test");

      expect(response.status).toBe(503);
      expect(response.headers.get("x-rejected-by")).toBeNull();
      expect(await response.json()).toEqual({
        message: "Service unavailable",
        type: "server_error",
      });
      expect(client.lines).toEqual([
        expect.objectContaining({
          level: 40,
          msg: "handler: returned a server error",
          ...telemetry("domain_request_server_error", { status: 503 }),
        }),
      ]);
      expectNotLogged(client.lines, "UPSTREAM_UNAVAILABLE");
    });

    it.each<[string, () => unknown, RouteConfig["responses"], string]>([
      [
        "a server error with a body",
        () => ({ status: 503, body: { message: SECRET } }),
        { 200: TodoSchema },
        "body: not allowed, status 503 is a server error",
      ],
      [
        "a body its schema refuses",
        () => ({ status: 200, body: { ...TODO, id: 1, title: SECRET } }),
        { 200: TodoSchema },
        "body: invalid, must match the schema for status 200",
      ],
      [
        "a body for a status without one",
        () => ({ status: 204, body: { note: SECRET } }),
        { 204: null },
        "body: not allowed, status 204 has no body",
      ],
    ])(
      "of %s is a 500, logged at error with the problem and nothing of what it held",
      async (_case, handler, responses, problem) => {
        const client = createTestClient(domainWithHandler(handler, responses));

        const response = await client.get("/v1/test");

        expect(response.status).toBe(500);
        expect(response.headers.get("x-rejected-by")).toBe("domain");
        expect(client.lines).toEqual([
          expect.objectContaining({
            level: 50,
            msg: "handler: returned a result its route does not allow",
            ...telemetry("domain_result_invalid", { status: 500, problem }),
          }),
        ]);
        expectNotLogged(client.lines, SECRET);
      },
    );

    it("that throws is a 500, logged at error by where it was thrown and not by what it said", async () => {
      const client = createTestClient(
        domainWithHandler(
          () => {
            throw new Error(SECRET);
          },
          { 204: null },
        ),
      );

      const response = await client.get("/v1/test");

      expect(response.status).toBe(500);
      expect(client.lines).toEqual([
        expect.objectContaining({
          level: 50,
          msg: "handler: threw an unexpected error",
          ...telemetry("domain_handler_failed", {
            status: 500,
            frames: expect.arrayContaining([
              expect.stringContaining("app.test.ts"),
            ]) as string[],
          }),
        }),
      ]);
      expectNotLogged(client.lines, SECRET);
    });

    it.each<[InvocationFailure, number]>([
      ["timed_out", 504],
      ["function_error", 502],
      ["invalid_response", 502],
      ["invoke_failed", 500],
      ["aborted", 500],
    ])(
      "that lets a gateway's %s through is a %i, logged at warn with the reason",
      async (reason, status) => {
        const client = createTestClient(
          domainWithHandler(
            () => {
              throw new GatewayInvocationError(
                reason,
                "The gateway did not answer",
                { gateway: "gateway-a", operation: "getThing" },
              );
            },
            { 204: null },
          ),
        );

        const response = await client.get("/v1/test");

        expect(response.status).toBe(status);
        expect(response.headers.get("x-rejected-by")).toBe("domain");
        expect(client.lines).toEqual([
          expect.objectContaining({
            level: 40,
            msg: "gateway: call failed, uncaught by the handler",
            ...telemetry("domain_gateway_call_uncaught", {
              status,
              reason,
              gateway: "gateway-a",
              operation: "getThing",
            }),
          }),
        ]);
      },
    );

    it("that lets through a gateway's failure created without its call logs the reason alone", async () => {
      const client = createTestClient(
        domainWithHandler(
          () => {
            throw new GatewayInvocationError(
              "timed_out",
              "The gateway did not answer",
            );
          },
          { 204: null },
        ),
      );

      await client.get("/v1/test");

      const [line] = client.lines;

      expect(line).toMatchObject(
        telemetry("domain_gateway_call_uncaught", { reason: "timed_out" }),
      );
      expect(line).not.toHaveProperty("telemetry.details.gateway");
      expect(line).not.toHaveProperty("telemetry.details.operation");
    });

    // A domain's own copy of the gateway client can be newer than the SDK, with a reason it adds.
    it.each(["added_later", "constructor"])(
      "that lets a gateway's failure through for a reason the SDK does not know, %s, is a 500, logged at error",
      async (reason) => {
        const error = new GatewayInvocationError(
          "aborted",
          "The gateway did not answer",
        );

        const client = createTestClient(
          domainWithHandler(
            () => {
              throw Object.assign(error, { reason });
            },
            { 204: null },
          ),
        );

        const response = await client.get("/v1/test");

        expect(response.status).toBe(500);
        expect(client.lines).toEqual([
          expect.objectContaining({
            level: 50,
            msg: "handler: threw an unexpected error",
            ...telemetry("domain_handler_failed", { status: 500 }),
          }),
        ]);
        expectNotLogged(client.lines, reason);
      },
    );

    it("past the deadline is a 504, with the handler's signal aborted", async () => {
      vi.useFakeTimers();

      const handler = vi.fn(
        ({ signal }: { signal: AbortSignal }) =>
          new Promise((resolve) => {
            signal.addEventListener("abort", () => {
              resolve({ status: 204 });
            });
          }),
      );

      const client = createTestClient(
        domainWithHandler(handler, { 204: null }),
        {
          remainingTimeMs: 550,
        },
      );

      const response = await settled(client.get("/v1/test"));

      const [[context] = []] = handler.mock.calls;

      expect(response.status).toBe(504);
      expect(context?.signal.aborted).toBe(true);
      expect(client.lines).toEqual([
        expect.objectContaining({
          level: 40,
          msg: "handler: passed the request's deadline",
          ...telemetry("domain_deadline_passed", {
            status: 504,
            step: "handler",
          }),
        }),
      ]);
    });
  });

  describe("a call route", () => {
    const NoticeSchema = z.object({
      id: z.string(),
      status: z.enum(["READ", "UNREAD"]),
      tags: z.array(z.string()),
    });

    const NoticeParams = z.object({ noticeId: z.string() });

    // A domain of one call route, whose gateway answers each call with `answer`.
    function callDomain(
      key: string,
      route: RouteConfig,
      answer: (call: NoticesCall) => unknown,
    ): DomainConfig {
      return {
        name: "domain-a",
        gateways: { notices: noticesGateway(answer) },
        routes: { [key]: route },
      };
    }

    const succeed = (data: unknown) => () => ({
      ok: true,
      outcome: "ok",
      data,
    });

    it.each<
      [
        string,
        string,
        RouteConfig,
        (client: ReturnType<typeof createTestClient>) => Promise<Response>,
        unknown,
      ]
    >([
      [
        "params alone",
        "GET /v1/notices/{noticeId}",
        {
          call: "notices.getNotice",
          params: NoticeParams,
          responses: { 200: NoticeSchema },
        },
        (client) => client.get("/v1/notices/n-1"),
        { noticeId: "n-1" },
      ],
      [
        "query alone",
        "GET /v1/notices",
        {
          call: "notices.searchNotices",
          query: z.strictObject({
            status: z.enum(["READ", "UNREAD"]).optional(),
            tag: z.array(z.string()).optional(),
          }),
          responses: { 200: z.array(NoticeSchema) },
        },
        (client) => client.get("/v1/notices?tag=a&tag=b"),
        { tag: ["a", "b"] },
      ],
      [
        "the body alone, as the payload",
        "POST /v1/notices",
        {
          call: "notices.createNotice",
          body: z.strictObject({ note: z.string() }),
          responses: { 201: null },
        },
        (client) => client.post("/v1/notices", { note: "Renew" }),
        { payload: { note: "Renew" } },
      ],
      [
        "params, query and a body its schema reshapes",
        "PATCH /v1/notices/{noticeId}",
        {
          call: "notices.updateNotice",
          params: NoticeParams,
          query: z.strictObject({ notify: z.boolean().optional() }),
          body: z
            .strictObject({ read: z.boolean() })
            .transform(({ read }) => ({ status: read ? "READ" : "UNREAD" })),
          responses: { 202: null },
        },
        (client) => client.patch("/v1/notices/n-1?notify=true", { read: true }),
        { noticeId: "n-1", notify: true, payload: { status: "READ" } },
      ],
      [
        "nothing",
        "GET /v1/notices",
        {
          call: "notices.listNotices",
          responses: { 200: z.array(NoticeSchema) },
        },
        (client) => client.get("/v1/notices"),
        {},
      ],
    ])(
      "builds the operation's input from %s",
      async (_case, key, route, send, input) => {
        const answer = vi.fn(({ operation }: NoticesCall) =>
          succeed(operation === "getNotice" ? NOTICE : [NOTICE])(),
        );

        const response = await send(
          createTestClient(callDomain(key, route, answer)),
        );

        expect(response.status).toBeLessThan(300);
        expect(answer).toHaveBeenCalledExactlyOnceWith({
          operation: route.call?.split(".")[1],
          input,
        });
      },
    );

    it("answers with its one success, the data written by the response's schema, and logs the call and the request", async () => {
      const client = createTestClient(
        callDomain(
          "GET /v1/notices/{noticeId}",
          {
            call: "notices.getNotice",
            params: NoticeParams,
            responses: { 200: NoticeSchema },
          },
          succeed({ ...NOTICE, note: SECRET }),
        ),
      );

      const response = await client.get("/v1/notices/n-1");

      expect(response.status).toBe(200);
      expect(response.headers.get("x-rejected-by")).toBeNull();
      // A field the schema doesn't declare never leaves, though no code of the domain's ran.
      expect(await response.json()).toEqual(NOTICE);
      expect(client.lines).toEqual([
        expect.objectContaining({
          level: 30,
          msg: "gateway: call answered",
          ...telemetry("domain_gateway_called", {
            gateway: "notices",
            operation: "getNotice",
            outcome: "ok",
          }),
        }),
        expect.objectContaining({
          level: 30,
          msg: "request: answered by its route",
          route: "GET /v1/notices/{noticeId}",
          ...telemetry("domain_request_answered", { status: 200 }),
        }),
      ]);
      expectNotLogged(client.lines, SECRET);
    });

    it.each<[string, number]>([
      ["dropped by a success declared null", 202],
      ["dropped by a 204", 204],
    ])("answers with its data %s", async (_case, status) => {
      const client = createTestClient(
        callDomain(
          "PATCH /v1/notices/{noticeId}",
          {
            call: "notices.updateNotice",
            params: NoticeParams,
            body: z.strictObject({}),
            responses: { [status]: null },
          },
          () => ({ ok: true, outcome: "accepted", data: { note: SECRET } }),
        ),
      );

      const response = await client.patch("/v1/notices/n-1", {});

      expect(response.status).toBe(status);
      expect(await response.text()).toBe("");
    });

    it.each<[string, RouteConfig["responses"], number, string]>([
      [
        "NOT_FOUND",
        { 200: NoticeSchema, 404: null },
        404,
        "request: answered by its route",
      ],
      [
        "UPSTREAM_TIMEOUT",
        { 200: NoticeSchema, 404: null },
        504,
        "handler: returned a server error",
      ],
    ])(
      "answers a gateway's %s by the rule a handler's error envelope follows",
      async (code, responses, status, msg) => {
        const client = createTestClient(
          callDomain(
            "GET /v1/notices/{noticeId}",
            { call: "notices.getNotice", params: NoticeParams, responses },
            () => ({ ok: false, error: { code } }),
          ),
        );

        const response = await client.get("/v1/notices/n-1");

        expect(response.status).toBe(status);
        expect(response.headers.get("x-rejected-by")).toBeNull();
        expect(client.lines.at(-1)).toMatchObject({
          msg,
          telemetry: { details: { status } },
        });
      },
    );

    it("answers data its response's schema refuses with a 502, logged at warn without the data", async () => {
      const client = createTestClient(
        callDomain(
          "GET /v1/notices/{noticeId}",
          {
            call: "notices.getNotice",
            params: NoticeParams,
            responses: { 200: NoticeSchema },
          },
          succeed({ ...NOTICE, status: SECRET }),
        ),
      );

      const response = await client.get("/v1/notices/n-1");

      expect(response.status).toBe(502);
      expect(response.headers.get("x-rejected-by")).toBe("domain");
      expect(await response.json()).toEqual({
        message: "Bad gateway",
        type: "server_error",
      });
      expect(client.lines.at(-1)).toEqual(
        expect.objectContaining({
          level: 40,
          msg: "gateway: answered with data its route refuses",
          ...telemetry("domain_gateway_data_refused", {
            status: 502,
            problem: "body: invalid, must match the schema for status 200",
            gateway: "notices",
            operation: "getNotice",
          }),
        }),
      );
      expectNotLogged(client.lines, SECRET);
    });

    it("answers a response's schema that throws with a 500, as for a handler", async () => {
      const client = createTestClient(
        callDomain(
          "GET /v1/notices",
          {
            call: "notices.listNotices",
            responses: {
              200: z.array(NoticeSchema).transform(() => {
                throw new Error(SECRET);
              }),
            },
          },
          succeed([NOTICE]),
        ),
      );

      const response = await client.get("/v1/notices");

      expect(response.status).toBe(500);
      expect(client.lines.at(-1)).toMatchObject({
        msg: "response: failed, its schema threw",
      });
    });

    it("answers a call the gateway doesn't answer as a handler's uncaught failure", async () => {
      const failing = Object.assign(
        () => ({
          listNotices: () =>
            Promise.reject(
              new GatewayInvocationError(
                "function_error",
                "The gateway did not answer",
                { gateway: "notices", operation: "listNotices" },
              ),
            ),
        }),
        { gatewayId: "notices" },
      );

      const client = createTestClient({
        name: "domain-a",
        gateways: { notices: failing },
        routes: {
          "GET /v1/notices": {
            call: "notices.listNotices",
            responses: { 200: z.array(NoticeSchema) },
          },
        },
      });

      const response = await client.get("/v1/notices");

      expect(response.status).toBe(502);
      expect(client.lines).toEqual([
        expect.objectContaining({
          msg: "gateway: call failed, uncaught by the handler",
          ...telemetry("domain_gateway_call_uncaught", {
            status: 502,
            reason: "function_error",
            gateway: "notices",
            operation: "listNotices",
          }),
        }),
      ]);
    });

    // The call is logged as timed out, which is how a gateway's timeouts are counted. The client
    // times out with AbortSignal.timeout, which the fake clock doesn't move, so here it runs on the
    // fake clock's own timers. The request's signal aborts as the deadline passes, first, so a
    // call passing it on would be logged as abandoned.
    it("answers a call past the deadline with a 504, as for a handler, its call timed out", async () => {
      vi.useFakeTimers();

      const timeout = vi
        .spyOn(AbortSignal, "timeout")
        .mockImplementation((ms) => {
          const controller = new AbortController();

          setTimeout(() => {
            controller.abort(new DOMException("Timed out", "TimeoutError"));
          }, ms);

          return controller.signal;
        });

      try {
        const client = createTestClient(
          callDomain(
            "GET /v1/notices",
            {
              call: "notices.listNotices",
              responses: { 200: z.array(NoticeSchema) },
            },
            () => new Promise(() => undefined),
          ),
          { remainingTimeMs: 550 },
        );

        const response = await settled(client.get("/v1/notices"));

        await vi.advanceTimersByTimeAsync(10);

        expect(response.status).toBe(504);
        expect(client.lines).toEqual([
          expect.objectContaining({
            msg: "handler: passed the request's deadline",
            ...telemetry("domain_deadline_passed", {
              status: 504,
              step: "handler",
            }),
          }),
          expect.objectContaining({
            msg: "gateway: call failed",
            ...telemetry("domain_gateway_called", {
              gateway: "notices",
              operation: "listNotices",
              reason: "timed_out",
            }),
          }),
        ]);
      } finally {
        timeout.mockRestore();
      }
    });

    it("refuses, as the function loads, an operation its gateway does not have", () => {
      expect(() =>
        createTestClient(
          callDomain(
            "GET /v1/notices",
            { call: "notices.listNotes", responses: { 200: null } },
            succeed([]),
          ),
        ),
      ).toThrow(
        new DomainConfigError([
          'routes["GET /v1/notices"].call: operation "listNotes" not found, gateway "notices" has no such operation',
        ]),
      );
    });

    it("refuses an operation that every object inherits", () => {
      expect(() =>
        createTestClient(
          callDomain(
            "GET /v1/notices",
            { call: "notices.constructor", responses: { 200: null } },
            succeed([]),
          ),
        ),
      ).toThrow(DomainConfigError);
    });

    it("answers beside a handler in one domain", async () => {
      const client = createTestClient({
        name: "domain-a",
        gateways: { notices: noticesGateway(succeed([NOTICE])) },
        routes: {
          "GET /v1/notices": {
            call: "notices.listNotices",
            responses: { 200: z.array(NoticeSchema) },
          },
          "GET /v1/count": {
            handler: () => ({ status: 200, body: { count: 1 } }),
            responses: { 200: z.object({ count: z.number() }) },
          },
        },
      });

      expect(await (await client.get("/v1/notices")).json()).toEqual([NOTICE]);
      expect(await (await client.get("/v1/count")).json()).toEqual({
        count: 1,
      });
    });
  });

  it("counts the time spent reading the request against the deadline", async () => {
    vi.useFakeTimers();

    const handler = vi.fn(async () => {
      await wait(100);

      return { status: 204 };
    });

    // 200ms to answer in: the body's schema takes 150 of them, so a handler that takes 100 more
    // is past the deadline, though it took less than 200 itself.
    const client = createTestClient(
      domainWithHandler(
        handler,
        { 204: null },
        {
          key: "POST /v1/test",
          body: z.strictObject({
            title: z.string().refine(async () => {
              await wait(150);

              return true;
            }),
          }),
        },
      ),
      { remainingTimeMs: 700 },
    );

    const response = await settled(client.post("/v1/test", { title: "Renew" }));

    expect(handler).toHaveBeenCalledOnce();
    expect(response.status).toBe(504);
  });

  describe("past the deadline before the handler", () => {
    function expectNeverCalled(
      response: Response,
      handler: () => unknown,
      lines: readonly LogLine[],
    ): void {
      expect(response.status).toBe(504);
      expect(handler).not.toHaveBeenCalled();
      expect(lines).toEqual([
        expect.objectContaining({
          level: 40,
          msg: "request: passed its deadline before its handler ran",
          ...telemetry("domain_deadline_passed", {
            status: 504,
            step: "before_handler",
          }),
        }),
      ]);
    }

    it("while the input is read is a 504, and the handler is never called", async () => {
      vi.useFakeTimers();

      const handler = vi.fn(() => ({ status: 204 }));

      // 200ms to answer in, and the body's schema takes 300 of them.
      const client = createTestClient(
        domainWithHandler(
          handler,
          { 204: null },
          {
            key: "POST /v1/test",
            body: z.strictObject({
              title: z.string().refine(async () => {
                await wait(300);

                return true;
              }),
            }),
          },
        ),
        { remainingTimeMs: 700 },
      );

      const response = await settled(
        client.post("/v1/test", { title: "Renew" }),
      );

      expectNeverCalled(response, handler, client.lines);
    });

    it("once the input is read is a 504, and the handler is never called", async () => {
      const handler = vi.fn(() => ({ status: 204 }));

      // No time to answer in, though the input is read at once.
      const client = createTestClient(
        domainWithHandler(handler, { 204: null }),
        { remainingTimeMs: 500 },
      );

      const response = await client.get("/v1/test");

      expectNeverCalled(response, handler, client.lines);
    });
  });

  it("is a 504 when the response's schema passes the deadline", async () => {
    vi.useFakeTimers();

    const client = createTestClient(
      domainWithHandler(() => ({ status: 200, body: { id: "1" } }), {
        200: z.object({ id: z.string() }).refine(async () => {
          await wait(300);

          return true;
        }),
      }),
      { remainingTimeMs: 700 },
    );

    const response = await settled(client.get("/v1/test"));

    expect(response.status).toBe(504);
    expect(client.lines).toEqual([
      expect.objectContaining({
        level: 40,
        msg: "response: passed the request's deadline",
        ...telemetry("domain_deadline_passed", {
          status: 504,
          step: "response",
        }),
      }),
    ]);
  });

  describe("a schema", () => {
    // A refinement rather than a transform, which a path or query field may not have.
    const throwing = z.string().refine(() => {
      throw new Error(SECRET);
    });

    it.each<[string, Partial<RouteConfig> & { key: string }, Request]>([
      [
        "query",
        { key: "GET /v1/test", query: z.strictObject({ tag: throwing }) },
        new Request("https://domain.example/v1/test?tag=a"),
      ],
      [
        "params",
        { key: "GET /v1/test/{id}", params: z.object({ id: throwing }) },
        new Request("https://domain.example/v1/test/a"),
      ],
      [
        "body",
        { key: "POST /v1/test", body: z.strictObject({ title: throwing }) },
        new Request("https://domain.example/v1/test", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ title: "Renew" }),
        }),
      ],
      [
        "unsealed",
        { key: "GET /v1/test", sealed: { text: throwing } },
        new Request("https://domain.example/v1/test", {
          headers: { [UNSEALED_HEADER]: "YQ" },
        }),
      ],
    ])(
      "for %s that throws is a 500, logged at error as its own failure, and no handler runs",
      async (part, route, request) => {
        const handler = vi.fn(() => ({ status: 204 }));

        const client = createTestClient(
          domainWithHandler(handler, { 204: null }, route),
        );

        const response = await client.fetch(request);

        expect(handler).not.toHaveBeenCalled();
        expect(response.status).toBe(500);
        expect(response.headers.get("x-rejected-by")).toBe("domain");
        expect(client.lines).toEqual([
          expect.objectContaining({
            level: 50,
            msg: `${part}: failed, its schema threw`,
            route: route.key,
            ...telemetry("domain_schema_failed", {
              status: 500,
              part,
              frames: expect.arrayContaining([
                expect.stringContaining("app.test.ts"),
              ]) as string[],
            }),
          }),
        ]);
        expectNotLogged(client.lines, SECRET);
      },
    );

    it("for a response that throws is a 500, logged at error as its own failure, not the handler's", async () => {
      const client = createTestClient(
        domainWithHandler(() => ({ status: 200, body: { id: "1" } }), {
          200: z.object({ id: throwing }),
        }),
      );

      const response = await client.get("/v1/test");

      expect(response.status).toBe(500);
      expect(client.lines).toEqual([
        expect.objectContaining({
          level: 50,
          msg: "response: failed, its schema threw",
          route: TEST_ROUTE,
          ...telemetry("domain_schema_failed", {
            status: 500,
            part: "response",
          }),
        }),
      ]);
      expectNotLogged(client.lines, SECRET);
    });

    it("for a body finds a field only where the request set it, never one every object inherits", async () => {
      const clientFor = (body: z.ZodType) =>
        createTestClient(
          domainWithHandler(
            () => ({ status: 204 }),
            { 204: null },
            { key: "POST /v1/test", body },
          ),
        );

      const required = clientFor(z.strictObject({ toString: z.unknown() }));

      const optional = clientFor(
        z.strictObject({ toString: z.string().optional() }),
      );

      expect((await required.post("/v1/test", {})).status).toBe(400);
      expect((await optional.post("/v1/test", {})).status).toBe(204);
    });

    it("with async refinements checks each part and the response", async () => {
      const nonEmpty = z
        .string()
        .refine((value) => Promise.resolve(value !== ""));

      const client = createTestClient(
        domainWithHandler(
          ({ params, query, body }: Record<string, { value: string }>) => ({
            status: 200,
            body: { value: `${params?.value}${query?.value}${body?.value}` },
          }),
          { 200: z.object({ value: nonEmpty }) },
          {
            key: "POST /v1/test/{value}",
            params: z.object({ value: nonEmpty }),
            query: z.strictObject({ value: nonEmpty }),
            body: z.strictObject({ value: nonEmpty }),
          },
        ),
      );

      const answered = await client.post("/v1/test/a?value=b", { value: "c" });

      const refused = await client.post("/v1/test/a?value=b", { value: "" });

      expect(answered.status).toBe(200);
      expect(await answered.json()).toEqual({ value: "abc" });
      expect(refused.status).toBe(400);
      expect(client.lines).toEqual([
        expect.objectContaining({ msg: "request: answered by its route" }),
        expect.objectContaining({
          msg: "body: refused, rejected by its schema",
        }),
      ]);
    });
  });

  describe("logging", () => {
    it("writes a handler's own lines with the request's trace ID and route, and the caller's IDs redacted", async () => {
      // As a handler would come by them: in what a gateway answered.
      const caller = { pairwiseId: "user-a", pushId: "push-a" };
      const client = createTestClient(
        domainWithHandler(
          ({ log }: { log: Logger }) => {
            log.error({ todo: TODO, caller }, "handler line");

            return { status: 204 };
          },
          { 204: null },
        ),
        { caller },
      );

      await client.fetch(
        new Request("https://domain.example/v1/test", {
          headers: { [CORRELATION_ID_HEADER]: TRACE_ID },
        }),
      );

      expect(client.lines).toEqual([
        expect.objectContaining({
          level: 50,
          msg: "handler line",
          traceId: TRACE_ID,
          route: TEST_ROUTE,
          todo: TODO,
          caller: { pairwiseId: REDACTED, pushId: REDACTED },
        }),
        expect.objectContaining({
          msg: "request: answered by its route",
          ...telemetry("domain_request_answered", { status: 204 }),
        }),
      ]);
    });

    // Each alone, so one of them left unredacted is not hidden by another on its line.
    it.each([
      ["token", unsignedCallerToken()],
      ["pairwiseId", "test-user"],
      ["pushId", "test-push-id"],
    ])(
      "redacts the caller's %s from all a handler writes, and what it throws",
      async (_, value) => {
        const client = createTestClient(
          domainWithHandler(
            async ({ log }: { log: Logger }) => {
              log.info(`message ${value}`);
              log.info({ nested: [{ value }] }, "field");
              log.info({ [value]: true }, "name");
              log.child({ value }).info("binding");
              log.error({ err: new Error(value) }, "error");

              await Promise.resolve();

              log.info({ value }, "awaited");

              throw new Error(value);
            },
            { 204: null },
          ),
        );

        const response = await client.get("/v1/test");

        expect(response.status).toBe(500);
        expect(client.lines).toMatchObject([
          { msg: REDACTED },
          { msg: "field", nested: [{ value: REDACTED }] },
          { msg: "name", [REDACTED]: true },
          { msg: "binding", value: REDACTED },
          { msg: "error", err: { message: REDACTED, stack: REDACTED } },
          { msg: "awaited", value: REDACTED },
          { msg: "handler: threw an unexpected error" },
        ]);
        expectNotLogged(client.lines, value);
      },
    );

    it("writes API Gateway's and Lambda's request IDs and the X-Ray trace ID on every line", async () => {
      const { lines, destination } = captureLogs();

      const app = createApp(
        domainWithHandler(
          ({ log }: { log: Logger }) => {
            log.info("handler line");

            return { status: 204 };
          },
          { 204: null },
        ),
        { destination },
      );

      const ids = {
        apiRequestId: "00000000-0000-4000-8000-000000000001",
        lambdaRequestId: "c6af9ac6-7b61-11e6-9a41-93e812345678",
        xrayTraceId: "1-6759e988-bd862e3fe1be46a994272794",
      };

      const request = await signedRequest("/v1/test");

      await app.handle(() => request, {
        remainingTimeMs: 10_000,
        coldStart: false,
        ...ids,
      });

      expect(lines).toEqual([
        expect.objectContaining({ ...ids, msg: "handler line" }),
        expect.objectContaining({
          ...ids,
          msg: "request: answered by its route",
        }),
      ]);
    });
  });

  describe("a gateway call", () => {
    function settleGatewayCalls(
      ...calls: readonly Omit<SettledCall, "startedAt">[]
    ) {
      const [[caller] = []] = vi.mocked(callerModule.withCallerContext).mock
        .calls;

      assert.isDefined(caller);

      const { onCallSettled } = caller;

      assert.isDefined(onCallSettled);

      for (const call of calls) {
        onCallSettled({ ...call, startedAt: Date.now() });
      }
    }

    const GATEWAY_CALL = {
      gateway: "gateway-a",
      operation: "getThing",
      durationMs: 5,
    };

    it("sends the request's trace ID with each call", async () => {
      const client = createTestClient(
        domainWithHandler(() => ({ status: 204 }), { 204: null }),
      );

      await client.fetch(
        new Request("https://domain.example/v1/test", {
          headers: { [CORRELATION_ID_HEADER]: TRACE_ID },
        }),
      );
      await client.get("/v1/test");

      const [[traced] = [], [untraced] = []] = vi.mocked(
        callerModule.withCallerContext,
      ).mock.calls;

      assert.isDefined(traced);
      expect(traced.traceId).toBe(TRACE_ID);

      assert.isDefined(untraced);
      expect(untraced).not.toHaveProperty("traceId");
    });

    it("is logged once for each call, with the request's IDs, its route and the call's ID, by what became of it", async () => {
      const client = createTestClient(
        domainWithHandler(
          () => {
            settleGatewayCalls(
              { ...GATEWAY_CALL, callId: "call-a", result: { outcome: "ok" } },
              {
                ...GATEWAY_CALL,
                callId: "call-b",
                result: { code: "NOT_FOUND" },
              },
              {
                ...GATEWAY_CALL,
                callId: "call-c",
                result: { reason: "timed_out" },
              },
            );

            return { status: 204 };
          },
          { 204: null },
        ),
      );

      await client.fetch(
        new Request("https://domain.example/v1/test", {
          headers: { [CORRELATION_ID_HEADER]: TRACE_ID },
        }),
      );

      const called = (
        level: LogLevel,
        msg: string,
        callId: string,
        details: object,
      ): unknown =>
        expect.objectContaining({
          level: LOG_LEVELS[level],
          msg,
          domain: "domain-a",
          traceId: TRACE_ID,
          route: TEST_ROUTE,
          callId,
          telemetry: {
            event: "domain_gateway_called",
            details: {
              ...GATEWAY_CALL,
              startMs: expect.any(Number) as number,
              ...details,
            },
          },
        });

      expect(client.lines).toEqual([
        called("info", "gateway: call answered", "call-a", { outcome: "ok" }),
        called("warn", "gateway: call answered with an error", "call-b", {
          code: "NOT_FOUND",
        }),
        called("warn", "gateway: call failed", "call-c", {
          reason: "timed_out",
        }),
        expect.objectContaining({ msg: "request: answered by its route" }),
      ]);
    });

    it("starts at the time since the request was received", async () => {
      vi.useFakeTimers({ now: 0 });

      const client = createTestClient(
        domainWithHandler(
          async () => {
            await wait(30);

            settleGatewayCalls({
              ...GATEWAY_CALL,
              callId: "call-a",
              result: { outcome: "ok" },
            });

            return { status: 204 };
          },
          { 204: null },
        ),
      );

      await settled(client.get("/v1/test"));

      expect(client.lines).toMatchObject([
        { telemetry: { details: { startMs: 30 } } },
        { msg: "request: answered by its route" },
      ]);
    });
  });

  describe("a failure of the SDK itself", () => {
    it("once a route is found is a 500, logged at error with its route", async () => {
      const { lines, destination } = captureLogs();

      const signed = await signedRequest("/v1/todos/1");

      const request: AppRequest = {
        ...signed,
        get body(): string {
          throw new Error(SECRET);
        },
      };

      const app = createApp(domain, { destination });

      const response = await app.handle(() => request, {
        remainingTimeMs: 10_000,
        coldStart: false,
      });

      expect(response.status).toBe(500);
      expect(lines).toEqual([
        expect.objectContaining({
          level: 50,
          msg: "sdk: failed while answering the request",
          route: "GET /v1/todos/{id}",
          ...telemetry("domain_failed", { status: 500 }),
        }),
      ]);
      expectNotLogged(lines, SECRET);
    });

    it("before a route is found is a 500, logged at error without one", async () => {
      const { lines, destination } = captureLogs();

      const signed = await signedRequest("/v1/todos/1");

      const request: AppRequest = {
        ...signed,
        get path(): string {
          throw new Error(SECRET);
        },
      };

      const app = createApp(domain, { destination });

      const response = await app.handle(() => request, {
        remainingTimeMs: 10_000,
        coldStart: false,
      });

      expect(response.status).toBe(500);
      expect(lines).toEqual([
        expect.objectContaining({
          level: 50,
          msg: "sdk: failed while answering the request",
        }),
      ]);
      expect(lines[0]).not.toHaveProperty("route");
    });

    it.each([Number.NaN, Number.POSITIVE_INFINITY])(
      "given a remaining time of %s is a 500, and no handler runs",
      async (remainingTimeMs) => {
        const { lines, destination } = captureLogs();

        const handler = vi.fn();

        const app = createApp(domainWithHandler(handler, { 200: TodoSchema }), {
          destination,
        });

        const request = await signedRequest("/v1/test");

        const response = await app.handle(() => request, {
          remainingTimeMs,
          coldStart: false,
        });

        expect(response.status).toBe(500);
        expect(handler).not.toHaveBeenCalled();
        expect(lines).toEqual([
          expect.objectContaining({
            level: 50,
            msg: "sdk: failed while answering the request",
          }),
        ]);
      },
    );
  });
});
