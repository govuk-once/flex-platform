import {
  CALLER_TOKEN_HEADER,
  CORRELATION_ID_HEADER,
} from "@repo/platform-contract/headers";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import domain from "../../test/fixtures/domain.ts";
import {
  TodoListSchema,
  TodoParamsSchema,
  TodoQuerySchema,
  TodoSchema,
} from "../../test/fixtures/schemas.ts";
import { unsignedCallerToken } from "../../test/fixtures/test-client.ts";
import { defineDomain } from "../define-domain.ts";
import type { Handler } from "../handler.ts";
import * as logging from "../runtime/logging.ts";
import type { ProxyEvent } from "./event.ts";
import { createLambdaHandler } from "./handler.ts";

// Every line the handler's logger writes, since a domain's function has no destination to give.
const { lines, destination } = await vi.hoisted(async () => {
  const { captureLogs } = await import("../../test/fixtures/captured-logs.ts");

  return captureLogs();
});

vi.mock("../runtime/logging.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof logging>();

  return {
    ...actual,
    createLogger: (name: string, options: logging.LoggerOptions = {}) =>
      actual.createLogger(name, { ...options, destination }),
  };
});

// createLambdaHandler replaces the process's console, so the test runner's is put back after.
const originalConsole = { ...console };

const CALLER = {
  pairwiseId: "SYNTHETIC_PAIRWISE_ID",
  pushId: "SYNTHETIC_PUSH_ID",
};

const LAMBDA_CONTEXT = {
  awsRequestId: "c6af9ac6-7b61-11e6-9a41-93e812345678",
  getRemainingTimeInMillis: () => 10_000,
};

function eventFor(
  httpMethod: string,
  path: string,
  fields: Partial<ProxyEvent> = {},
): ProxyEvent {
  return {
    httpMethod,
    path,
    multiValueHeaders: { [CALLER_TOKEN_HEADER]: [unsignedCallerToken(CALLER)] },
    multiValueQueryStringParameters: null,
    body: null,
    isBase64Encoded: false,
    requestContext: { requestTimeEpoch: Date.now() },
    ...fields,
  };
}

// A domain of one route, so a test's handler is written where it is used.
function listDomain(
  handler: Handler<"GET /v1/todos">,
  response: typeof TodoListSchema = TodoListSchema,
) {
  return defineDomain({
    name: "domain-a",
    routes: {
      "GET /v1/todos": {
        handler,
        query: TodoQuerySchema,
        responses: { 200: response },
      },
    },
  });
}

// The function refuses to load without it, so every test that makes one sets it.
beforeEach(() => {
  lines.length = 0;

  vi.stubEnv("FLEX_ENVIRONMENT", "development");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

afterAll(() => {
  Object.assign(console, originalConsole);
});

describe("createLambdaHandler", () => {
  it.each([
    ["unset", undefined],
    ["blank", " "],
  ])("refuses to make the function with FLEX_ENVIRONMENT %s", (_, value) => {
    vi.stubEnv("FLEX_ENVIRONMENT", value);

    expect(() => createLambdaHandler(domain)).toThrow(
      "Environment variable FLEX_ENVIRONMENT must be set",
    );
  });

  it("answers a request with FLEX_ENVIRONMENT set", async () => {
    const result = await createLambdaHandler(domain)(
      eventFor("GET", "/v1/todos"),
      LAMBDA_CONTEXT,
    );

    expect(result).toMatchObject({ statusCode: 200, body: '{"items":[]}' });
  });

  it("routes each event to its route's handler, with its path parameters read", async () => {
    const handler = createLambdaHandler(domain);

    const list = await handler(eventFor("GET", "/v1/todos"), LAMBDA_CONTEXT);

    const one = await handler(eventFor("GET", "/v1/todos/2"), LAMBDA_CONTEXT);

    expect(list).toMatchObject({ statusCode: 200, body: '{"items":[]}' });
    expect(one).toMatchObject({ statusCode: 200 });
    expect(JSON.parse(one.body)).toEqual({
      id: "2",
      title: "Tax a vehicle",
      done: true,
    });
  });

  it.each([
    ["a%20b", "a b"],
    ["a%2541", "a%41"],
    ["a%3Fb", "a?b"],
    ["caf%C3%A9", "caf\u00e9"],
    ["a+b", "a+b"],
  ])("decodes the path parameter %j once, to %j", async (sent, id) => {
    const getTodo = vi.fn<Handler<"GET /v1/todos/{id}">>(() => ({
      status: 200,
      body: { id: "1", title: "Renew", done: false },
    }));

    const todoDomain = defineDomain({
      name: "domain-a",
      routes: {
        "GET /v1/todos/{id}": {
          handler: getTodo,
          params: TodoParamsSchema,
          responses: { 200: TodoSchema },
        },
      },
    });

    await createLambdaHandler(todoDomain)(
      eventFor("GET", `/v1/todos/${sent}`),
      LAMBDA_CONTEXT,
    );

    expect(getTodo).toHaveBeenCalledWith(
      expect.objectContaining({ params: { id } }),
    );
  });

  it("answers a path no route has with the structured 404, and calls no handler", async () => {
    const result = await createLambdaHandler(domain)(
      eventFor("GET", "/v1/other"),
      LAMBDA_CONTEXT,
    );

    expect(result).toMatchObject({
      statusCode: 404,
      headers: { "x-rejected-by": "domain" },
    });
    expect(JSON.parse(result.body)).toEqual({
      message: "Not found",
      type: "client_error",
    });
    expect(lines).toEqual([
      expect.objectContaining({
        msg: "route: none matches the path",
        telemetry: {
          event: "domain_route_unknown",
          details: expect.objectContaining({ status: 404 }) as object,
        },
      }),
    ]);
  });

  it("writes the domain, its environment and the function's version, as Lambda sets them, on every line", async () => {
    vi.stubEnv("AWS_LAMBDA_FUNCTION_VERSION", "14");
    vi.stubEnv("FLEX_ENVIRONMENT", "development");

    const platformFields = {
      domain: "domain-a",
      environment: "development",
      functionVersion: "14",
    };

    const listTodos: Handler<"GET /v1/todos"> = () => {
      console.log("listing");

      return { status: 200, body: { items: [] } };
    };

    await createLambdaHandler(listDomain(listTodos))(
      eventFor("GET", "/v1/todos"),
      LAMBDA_CONTEXT,
    );

    expect(lines).toEqual([
      expect.objectContaining({ ...platformFields, msg: "listing" }),
      expect.objectContaining({
        ...platformFields,
        msg: "request: answered by its route",
      }),
    ]);
    // Unbundled, the SDK has no version to write.
    expect(lines[0]).not.toHaveProperty("sdkVersion");
  });

  it("writes the API's and the invocation's request IDs and X-Ray trace ID on the line", async () => {
    vi.stubEnv(
      "_X_AMZN_TRACE_ID",
      "Root=1-6759e988-bd862e3fe1be46a994272794;Parent=53995c3f42cd8ad8;Sampled=1",
    );

    const apiRequestId = "00000000-0000-4000-8000-000000000001";

    await createLambdaHandler(domain)(
      eventFor("GET", "/v1/todos", {
        requestContext: {
          requestTimeEpoch: Date.now(),
          requestId: apiRequestId,
        },
      }),
      LAMBDA_CONTEXT,
    );

    expect(lines).toEqual([
      expect.objectContaining({
        apiRequestId,
        lambdaRequestId: LAMBDA_CONTEXT.awsRequestId,
        xrayTraceId: "1-6759e988-bd862e3fe1be46a994272794",
        msg: "request: answered by its route",
      }),
    ]);
  });

  it.each([
    ["received before the function had loaded", -1_000, true],
    ["received once the function had loaded", 1_000, false],
  ])(
    "counts a cold start on the first request only, %s",
    async (_, receivedAfterMs, coldStart) => {
      const handler = createLambdaHandler(domain);

      const event = eventFor("GET", "/v1/todos", {
        requestContext: { requestTimeEpoch: Date.now() + receivedAfterMs },
      });

      await handler(event, LAMBDA_CONTEXT);
      await handler(event, LAMBDA_CONTEXT);

      const withColdStart = (value: boolean) =>
        expect.objectContaining({
          telemetry: expect.objectContaining({
            details: expect.objectContaining({ coldStart: value }) as object,
          }) as object,
        }) as object;

      expect(lines).toEqual([withColdStart(coldStart), withColdStart(false)]);
    },
  );

  it.each([
    [
      "GET",
      "/v1/todos/..",
      null,
      400,
      "request: refused, its path is not plain",
    ],
    ["GET", "/v1/todos", "{}", 400, "body: refused, not declared by the route"],
    ["HEAD", "/v1/todos", "{}", 405, "route: none for the method on this path"],
  ])(
    "refuses %s %j with body %j, logged with every ID and without the event",
    async (method, path, body, status, msg) => {
      const traceId = "1-5759e988-bd862e3fe1be46a994272793";

      const event = eventFor(method, path, { body });

      const result = await createLambdaHandler(domain)(
        {
          ...event,
          multiValueHeaders: {
            ...event.multiValueHeaders,
            [CORRELATION_ID_HEADER]: [traceId],
          },
        },
        LAMBDA_CONTEXT,
      );

      expect(result).toMatchObject({
        statusCode: status,
        headers: {
          "x-rejected-by": "domain",
          [CORRELATION_ID_HEADER]: traceId,
        },
      });
      expect(lines).toEqual([
        expect.objectContaining({
          level: 40,
          msg,
          traceId,
          lambdaRequestId: LAMBDA_CONTEXT.awsRequestId,
          telemetry: expect.objectContaining({
            details: expect.objectContaining({ status }) as object,
          }) as object,
        }),
      ]);
      expect(JSON.stringify(lines)).not.toContain("..");
    },
  );

  it.each([
    ["that is null", null],
    ["whose body is not text", { body: 123_456_789 }],
    [
      "with a header value that is not text",
      { multiValueHeaders: { accept: [123_456_789] } },
    ],
    [
      "with a query parameter's values not in a list",
      { multiValueQueryStringParameters: { page: 123_456_789 } },
    ],
  ])(
    "answers an event %s with a 500, on one line without what it holds",
    async (_, fields) => {
      // As Lambda gives an event: parsed, and held to no type.
      const event = JSON.parse(
        JSON.stringify(
          fields && { ...eventFor("GET", "/v1/todos"), ...fields },
        ),
      ) as ProxyEvent;

      const result = await createLambdaHandler(domain)(event, LAMBDA_CONTEXT);

      expect(result).toMatchObject({
        statusCode: 500,
        headers: { "x-rejected-by": "domain" },
      });
      expect(JSON.parse(result.body)).toEqual({
        message: "Internal server error",
        type: "server_error",
      });
      expect(lines).toEqual([
        expect.objectContaining({
          level: 50,
          msg: "sdk: failed while answering the request",
          lambdaRequestId: LAMBDA_CONTEXT.awsRequestId,
          telemetry: {
            event: "domain_failed",
            details: expect.objectContaining({
              status: 500,
              frames: expect.arrayContaining([
                expect.stringContaining("event.ts"),
              ]) as string[],
            }) as object,
          },
        }),
      ]);
      expect(JSON.stringify([lines, result])).not.toContain("123456789");
    },
  );

  it("stops waiting when the API does, before the invocation's time is up", async () => {
    const result = await createLambdaHandler(domain)(
      eventFor("GET", "/v1/todos", {
        requestContext: { requestTimeEpoch: Date.now() - 29_000 },
      }),
      LAMBDA_CONTEXT,
    );

    expect(result.statusCode).toBe(504);
    expect(lines).toEqual([
      expect.objectContaining({
        msg: "request: passed its deadline before its handler ran",
      }),
    ]);
  });

  it("writes a handler's console output through its log, with the caller's values redacted", async () => {
    const listTodos: Handler<"GET /v1/todos"> = () => {
      console.log("listing for", CALLER.pairwiseId);

      return { status: 200, body: { items: [] } };
    };

    await createLambdaHandler(listDomain(listTodos))(
      eventFor("GET", "/v1/todos"),
      LAMBDA_CONTEXT,
    );

    expect(lines).toEqual([
      expect.objectContaining({
        console: "log",
        msg: logging.REDACTED,
        route: "GET /v1/todos",
        lambdaRequestId: LAMBDA_CONTEXT.awsRequestId,
      }),
      expect.objectContaining({ msg: "request: answered by its route" }),
    ]);
    expect(JSON.stringify(lines)).not.toContain(CALLER.pairwiseId);
  });

  it.each([
    ["token", unsignedCallerToken(CALLER)],
    ["pairwiseId", CALLER.pairwiseId],
    ["pushId", CALLER.pushId],
  ])(
    "redacts the caller's %s from what an input schema, a handler and a response schema write to console",
    async (_, value) => {
      const write = (from: string) => {
        console.log(from, value);
        console.error(new Error(`${from} ${value}`));

        return true;
      };

      const getTodo: Handler<"GET /v1/todos/{id}"> = () => {
        write("handler");

        return { status: 200, body: { id: "1", title: "Renew", done: false } };
      };

      const written = defineDomain({
        name: "domain-a",
        routes: {
          "GET /v1/todos/{id}": {
            handler: getTodo,
            params: TodoParamsSchema.refine(() => write("params")),
            responses: { 200: TodoSchema.refine(() => write("response")) },
          },
        },
      });

      const result = await createLambdaHandler(written)(
        eventFor("GET", "/v1/todos/1"),
        LAMBDA_CONTEXT,
      );

      const redactedPair = [
        { console: "log", msg: logging.REDACTED },
        { console: "error", msg: logging.REDACTED },
      ];

      expect(result.statusCode).toBe(200);
      expect(lines).toMatchObject([
        ...redactedPair,
        ...redactedPair,
        ...redactedPair,
        { msg: "request: answered by its route" },
      ]);
      expect(JSON.stringify(lines)).not.toContain(value);
    },
  );

  it("redacts what a response's schema writes to console, as its handler's", async () => {
    const listTodos: Handler<"GET /v1/todos"> = () => ({
      status: 200,
      body: { items: [] },
    });

    const response = TodoListSchema.refine(() => {
      console.log("checking for", CALLER.pairwiseId);

      return true;
    });

    await createLambdaHandler(listDomain(listTodos, response))(
      eventFor("GET", "/v1/todos"),
      LAMBDA_CONTEXT,
    );

    expect(lines).toMatchObject([
      { msg: logging.REDACTED, route: "GET /v1/todos" },
      { msg: "request: answered by its route" },
    ]);
  });
});
