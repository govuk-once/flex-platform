import type { GatewayClientFactory } from "@govuk-once/flex-gateway-client";
import { describe, expect, expectTypeOf, it } from "vitest";
import { z, type ZodType } from "zod";

import domain from "../test/fixtures/domain.ts";
import {
  noticesGateway,
  type NoticesOperations,
} from "../test/fixtures/notices.ts";
import { getTodo } from "../test/fixtures/routes/get-todo.ts";
import {
  CreateTodoSchema,
  TodoListSchema,
  TodoParamsSchema,
  TodoSchema,
} from "../test/fixtures/schemas.ts";
import { checkDomain, DomainConfigError } from "./check-domain.ts";
import { defineDomain } from "./define-domain.ts";
import type { RESPONSE_STATUS_CODES } from "./http.ts";
import type { RefinedRoutes } from "./refine.ts";
import type { RegisteredRouteKey } from "./register.ts";
import type {
  DomainConfig,
  DomainRoutes,
  Join,
  Problem,
  RouteConfig,
} from "./types.ts";

// Where defineDomain refuses a route: the fields its checks put a problem on, or `never` for a
// route it takes. A case is held to where it is refused, not only to being refused, so one that
// is wrong in two ways cannot pass on the second when the first check stops working. A route
// that is not a RouteConfig at all never reaches the checks.
type RefusedAt<Key extends string, Route> =
  Record<Key, Route> extends DomainRoutes
    ? keyof RefinedRoutes<Record<Key, Route>>[Key]
    : "RouteConfig";

interface RouteCase {
  readonly key: string;
  readonly route: unknown;
  readonly at: readonly string[];
}

type RefusedAtEach<Cases extends Record<string, RouteCase>> = {
  [Case in keyof Cases]: RefusedAt<Cases[Case]["key"], Cases[Case]["route"]>;
};

type Expected<Cases extends Record<string, RouteCase>> = {
  [Case in keyof Cases]: Cases[Case]["at"][number];
};

const ROUTE_KEY_PROBLEM =
  'invalid route key, must be "<METHOD> /<version>/<path>"';

// Each case is one of the fixture's routes with one thing wrong.
const { routes } = domain;

const {
  "GET /v1/todos": LIST_ROUTE,
  "GET /v1/todos/{id}": GET_ROUTE,
  "POST /v1/todos": POST_ROUTE,
  "DELETE /v1/todos/{id}": DELETE_ROUTE,
} = routes;

// What only the types can see: the route a handler was typed for, and the type a schema takes.
const refusedByTypes = {
  "a handler typed for another route": {
    key: "POST /v1/todos",
    route: { ...POST_ROUTE, handler: getTodo },
    at: ["handler"],
  },
  "a handler typed for no route": {
    key: "GET /v1/todos",
    route: {
      ...LIST_ROUTE,
      handler: () => ({ status: 200, body: { items: [] } }),
    },
    at: ["handler"],
  },
  "a sealed value read as text by a schema that takes no string": {
    key: "GET /v1/todos",
    route: { ...LIST_ROUTE, sealed: { text: z.number() } },
    at: ["sealed"],
  },
} as const;

// What the types refuse and the check refuses too, so a configuration that bypassed the types is
// refused as it loads. check-domain.test.ts holds what the check reports for each.
const refusedByBoth = {
  "a parameter in the key without params": {
    key: "GET /v1/todos/{id}",
    route: LIST_ROUTE,
    at: ["params"],
  },
  "params on a key with no parameter": {
    key: "GET /v1/todos",
    route: { ...LIST_ROUTE, params: TodoParamsSchema },
    at: ["params"],
  },
  "params whose keys differ from the key's parameters": {
    key: "GET /v1/todos/{todoId}",
    route: GET_ROUTE,
    at: ["params"],
  },
  "a query that is not an object": {
    key: "GET /v1/todos",
    route: { ...LIST_ROUTE, query: z.string() },
    at: ["RouteConfig"],
  },
  "a path parameter that converts its input": {
    key: "GET /v1/todos/{id}",
    route: { ...GET_ROUTE, params: z.object({ id: z.coerce.number() }) },
    at: ["params"],
  },
  "an optional path parameter": {
    key: "GET /v1/todos/{id}",
    route: { ...GET_ROUTE, params: z.object({ id: z.string().optional() }) },
    at: ["params"],
  },
  "a query parameter that converts its input": {
    key: "GET /v1/todos",
    route: {
      ...LIST_ROUTE,
      query: z.strictObject({ page: z.coerce.number().optional() }),
    },
    at: ["query"],
  },
  "a query parameter that is an object": {
    key: "GET /v1/todos",
    route: {
      ...LIST_ROUTE,
      query: z.strictObject({ page: z.strictObject({ size: z.number() }) }),
    },
    at: ["query"],
  },
  "a body on GET": {
    key: "GET /v1/todos",
    route: { ...LIST_ROUTE, body: CreateTodoSchema },
    at: ["body"],
  },
  "a sealed value read as text by a schema that converts it": {
    key: "GET /v1/todos",
    route: { ...LIST_ROUTE, sealed: { text: z.coerce.string() } },
    at: ["sealed"],
  },
  "a sealed value read as both JSON and text": {
    key: "GET /v1/todos",
    route: {
      ...LIST_ROUTE,
      sealed: { json: z.object({}), text: z.string() },
    },
    at: ["RouteConfig"],
  },
  "a status the app reads as an expired token": {
    key: "GET /v1/todos",
    route: { ...LIST_ROUTE, responses: { 200: TodoListSchema, 403: null } },
    at: ["responses"],
  },
  "a 5xx status": {
    key: "GET /v1/todos",
    route: { ...LIST_ROUTE, responses: { 200: TodoListSchema, 502: null } },
    at: ["responses"],
  },
  "no responses": {
    key: "GET /v1/todos",
    route: { ...LIST_ROUTE, responses: {} },
    at: ["responses"],
  },
  "a schema for a status that has no body": {
    key: "DELETE /v1/todos/{id}",
    route: { ...DELETE_ROUTE, responses: { 204: TodoSchema } },
    at: ["responses"],
  },
  "a key that does not follow the grammar": {
    key: "GET /todos",
    route: LIST_ROUTE,
    at: [ROUTE_KEY_PROBLEM],
  },
  "errors, a name or function on a route": {
    key: "GET /v1/todos",
    route: {
      ...LIST_ROUTE,
      errors: ["not_found"],
      name: "listTodos",
      function: { memoryMb: 256 },
    },
    at: ["errors", "name", "function"],
  },
} as const;

function check(key: string, route: unknown): () => void {
  return () => {
    checkDomain({ name: "domain-a", routes: { [key]: route } });
  };
}

describe("defineDomain", () => {
  it("returns its argument", () => {
    const config = {
      name: "domain-a",
      routes: { "GET /v1/todos": LIST_ROUTE },
    };

    expect(defineDomain(config)).toBe(config);
  });

  it("keeps route keys as literals, and registers them for handlers", () => {
    type Keys =
      | "GET /v1/todos"
      | "GET /v1/todos/{id}"
      | "POST /v1/todos"
      | "PATCH /v1/todos/{id}"
      | "DELETE /v1/todos/{id}";

    expectTypeOf<keyof (typeof domain)["routes"]>().toEqualTypeOf<Keys>();
    expectTypeOf<RegisteredRouteKey>().toEqualTypeOf<Keys>();
  });

  it("accepts the fixture's routes, and the types refuse each mistake", () => {
    type ByTypes = typeof refusedByTypes;
    type ByBoth = typeof refusedByBoth;

    expectTypeOf<{
      [Key in keyof typeof routes]: RefusedAt<Key, (typeof routes)[Key]>;
    }>().toEqualTypeOf<{ [Key in keyof typeof routes]: never }>();
    expectTypeOf<RefusedAtEach<ByTypes>>().toEqualTypeOf<Expected<ByTypes>>();
    expectTypeOf<RefusedAtEach<ByBoth>>().toEqualTypeOf<Expected<ByBoth>>();
  });

  it("accepts path and query parameters of each type the SDK reads from text", () => {
    const params = z.object({ id: z.number() });

    const query = z.strictObject({
      tag: z.array(z.string()).optional(),
      archived: z.boolean().default(false),
      size: z.enum(["small", "large"]).optional(),
    });

    const route = { ...GET_ROUTE, params, query };

    expectTypeOf<
      RefusedAt<"GET /v1/todos/{id}", typeof route>
    >().toEqualTypeOf<never>();
    expect(check("GET /v1/todos/{id}", route)).not.toThrow();
  });

  it("accepts a sealed value read as JSON, its objects open, or as text", () => {
    const json = {
      ...LIST_ROUTE,
      sealed: { json: z.object({ linkId: z.uuid() }) },
    };

    const text = { ...LIST_ROUTE, sealed: { text: z.enum(["a", "b"]) } };

    expectTypeOf<
      RefusedAt<"GET /v1/todos", typeof json>
    >().toEqualTypeOf<never>();
    expectTypeOf<
      RefusedAt<"GET /v1/todos", typeof text>
    >().toEqualTypeOf<never>();
    expect(check("GET /v1/todos", json)).not.toThrow();
    expect(check("GET /v1/todos", text)).not.toThrow();
  });

  it("explains each refused status, naming the accepted ones from their constant", () => {
    type ResponsesProblem<Responses extends RouteConfig["responses"]> =
      RefinedRoutes<
        Record<"GET /v1/todos", { handler: object; responses: Responses }>
      >["GET /v1/todos"] extends { readonly responses: infer Problem }
        ? keyof Problem
        : never;

    type Accepted = Join<typeof RESPONSE_STATUS_CODES, ", ">;

    expectTypeOf<
      ResponsesProblem<{ 200: null; 302: null }>
    >().toEqualTypeOf<`status 302 not allowed, must be one of: ${Accepted}`>();
    expectTypeOf<
      ResponsesProblem<{ 200: null; 403: null }>
    >().toEqualTypeOf<"status 403 not allowed, the app treats it as an expired token">();
    expectTypeOf<
      ResponsesProblem<{ 200: null; 502: null }>
    >().toEqualTypeOf<"status 502 not allowed, any handler may return 500, 502, 503 or 504 undeclared">();
  });

  it.each(Object.entries(refusedByBoth))(
    "refuses %s as it loads too",
    (_case, { key, route }) => {
      expect(check(key, route)).toThrow(DomainConfigError);
    },
  );

  it.each(Object.entries(refusedByTypes))(
    "leaves %s to the types",
    (_case, { key, route }) => {
      expect(check(key, route)).not.toThrow();
    },
  );

  it("throws every problem the check finds, so a configuration is checked as it loads", () => {
    const define = () => defineDomain({ ...domain, name: "Domain_A" });

    expect(define).toThrow(DomainConfigError);
    expect(define).toThrow(
      "name: invalid format, must be 1 to 32 lowercase letters",
    );
  });

  it("takes a name, a description, its gateways and routes, and no function settings", () => {
    expectTypeOf<keyof DomainConfig>().toEqualTypeOf<
      "name" | "description" | "gateways" | "routes"
    >();
  });

  describe("a call route", () => {
    const createNotices = noticesGateway(() => undefined);

    type Gateways = { readonly notices: typeof createNotices };

    // Where the types refuse a route that calls the notices gateway.
    type CallRefusedAt<Key extends string, Route> =
      Record<Key, Route> extends DomainRoutes
        ? keyof RefinedRoutes<Record<Key, Route>, Gateways>[Key]
        : "RouteConfig";

    type CallRefusedAtEach<Cases extends Record<string, RouteCase>> = {
      [Case in keyof Cases]: CallRefusedAt<
        Cases[Case]["key"],
        Cases[Case]["route"]
      >;
    };

    // The problem the types report on a field, as its text.
    type ProblemAt<
      Key extends string,
      Route extends RouteConfig,
      Field extends string,
    > = RefinedRoutes<Record<Key, Route>, Gateways>[Key] extends {
      readonly [At in Field]: infer Problem;
    }
      ? keyof Problem
      : never;

    const Params = z.object({ noticeId: z.string() });

    const Notice = z.object({
      id: z.string(),
      // Stricter than the contract's open string, on purpose.
      status: z.enum(["READ", "UNREAD"]),
      tags: z.array(z.string()),
      note: z.string().optional(),
    });

    const GET = {
      call: "notices.getNotice",
      params: Params,
      responses: { 200: Notice, 404: null, 429: null },
    } as const;

    const accepted = {
      "params alone, with a stricter response": {
        key: "GET /v1/notices/{noticeId}",
        route: GET,
        at: [],
      },
      "an optional query field": {
        key: "GET /v1/notices",
        route: {
          call: "notices.searchNotices",
          query: z.strictObject({
            status: z.enum(["READ", "UNREAD"]).optional(),
            tag: z.array(z.string()).optional(),
          }),
          responses: { 200: z.array(Notice) },
        },
        at: [],
      },
      "a body alone": {
        key: "POST /v1/notices",
        route: {
          call: "notices.createNotice",
          body: z.strictObject({ note: z.string() }),
          responses: { 201: null },
        },
        at: [],
      },
      "params, query and a body with an optional field": {
        key: "PATCH /v1/notices/{noticeId}",
        route: {
          call: "notices.updateNotice",
          params: Params,
          query: z.strictObject({ notify: z.boolean().optional() }),
          body: z.strictObject({ status: z.enum(["READ"]).optional() }),
          responses: { 202: null },
        },
        at: [],
      },
      // The gateway refuses the extra field as INVALID_INPUT: the types leave it.
      "a body with a field the payload does not take": {
        key: "POST /v1/notices",
        route: {
          call: "notices.createNotice",
          body: z.strictObject({ note: z.string(), extra: z.string() }),
          responses: { 201: null },
        },
        at: [],
      },
      "a branded path parameter": {
        key: "GET /v1/notices/{noticeId}",
        route: {
          ...GET,
          params: z.object({ noticeId: z.string().brand<"NoticeId">() }),
        },
        at: [],
      },
      "no input, and no data": {
        key: "DELETE /v1/notices",
        route: {
          call: "notices.listNotices",
          responses: { 204: null },
        },
        at: [],
      },
    } as const;

    // What only the types can see: the gateway's operations, their input and their data.
    const callRefusedByTypes = {
      "an operation the gateway does not have": {
        key: "GET /v1/notices/{noticeId}",
        route: { ...GET, call: "notices.getNotise" },
        at: ["call"],
      },
      "an input field the operation does not take": {
        key: "GET /v1/notices/{noticeId}",
        route: { ...GET, query: z.strictObject({ page: z.number() }) },
        at: ["call"],
      },
      "an input field the operation needs left out": {
        key: "GET /v1/notices",
        route: { call: "notices.getNotice", responses: { 200: Notice } },
        at: ["call"],
      },
      "an input field of another type": {
        key: "GET /v1/notices/{noticeId}",
        route: { ...GET, query: z.strictObject({ verbose: z.string() }) },
        at: ["call"],
      },
      "a response that reads a field the data does not have": {
        key: "GET /v1/notices/{noticeId}",
        route: {
          ...GET,
          responses: { 200: z.object({ id: z.string(), title: z.string() }) },
        },
        at: ["responses"],
      },
      "a response that reads a field as another type": {
        key: "GET /v1/notices/{noticeId}",
        route: { ...GET, responses: { 200: z.object({ id: z.number() }) } },
        at: ["responses"],
      },
      "a call that is not written out": {
        key: "GET /v1/notices/{noticeId}",
        route: { ...GET, call: GET.call as string },
        at: ["call"],
      },
      "a response with a schema to an operation with no data": {
        key: "DELETE /v1/notices/{noticeId}",
        route: {
          call: "notices.deleteNotice",
          params: Params,
          responses: { 200: Notice },
        },
        at: ["responses"],
      },
    } as const;

    // What the types refuse and checkDomain refuses too.
    const callRefusedByBoth = {
      "a handler beside the call": {
        key: "GET /v1/notices/{noticeId}",
        route: { ...GET, handler: getTodo },
        at: ["call"],
      },
      "neither a handler nor a call": {
        key: "GET /v1/notices/{noticeId}",
        route: { params: Params, responses: { 200: Notice } },
        at: ["handler"],
      },
      "a call without the form": {
        key: "GET /v1/notices/{noticeId}",
        route: { ...GET, call: "notices" },
        at: ["call"],
      },
      "a gateway the domain does not declare": {
        key: "GET /v1/notices/{noticeId}",
        route: { ...GET, call: "udp.getNotice" },
        at: ["call"],
      },
      "no success": {
        key: "GET /v1/notices/{noticeId}",
        route: { ...GET, responses: { 404: null } },
        at: ["responses"],
      },
      "two successes": {
        key: "GET /v1/notices/{noticeId}",
        route: { ...GET, responses: { 200: Notice, 201: Notice } },
        at: ["responses"],
      },
      "a failure the SDK cannot answer with": {
        key: "GET /v1/notices/{noticeId}",
        route: { ...GET, responses: { 200: Notice, 404: z.object({}) } },
        at: ["responses"],
      },
      "a sealed value": {
        key: "GET /v1/notices/{noticeId}",
        route: { ...GET, sealed: { text: z.string() } },
        at: ["sealed"],
      },
      "a field in both params and query": {
        key: "GET /v1/notices/{noticeId}",
        route: { ...GET, query: z.strictObject({ noticeId: z.string() }) },
        at: ["query"],
      },
      "a field called payload": {
        key: "GET /v1/notices/{noticeId}",
        route: { ...GET, query: z.strictObject({ payload: z.string() }) },
        at: ["call"],
      },
    } as const;

    function checkCall(key: string, route: unknown): () => void {
      return () => {
        checkDomain({
          name: "domain-a",
          gateways: { notices: createNotices },
          routes: { [key]: route },
        });
      };
    }

    it("accepts a call whose input and data fit the operation", () => {
      type Accepted = typeof accepted;

      expectTypeOf<CallRefusedAtEach<Accepted>>().toEqualTypeOf<
        Expected<Accepted>
      >();

      for (const { key, route } of Object.values(accepted)) {
        expect(checkCall(key, route)).not.toThrow();
      }
    });

    it("refuses each mistake in the types", () => {
      type ByTypes = typeof callRefusedByTypes;
      type ByBoth = typeof callRefusedByBoth;

      expectTypeOf<CallRefusedAtEach<ByTypes>>().toEqualTypeOf<
        Expected<ByTypes>
      >();
      expectTypeOf<CallRefusedAtEach<ByBoth>>().toEqualTypeOf<
        Expected<ByBoth>
      >();
    });

    it.each(Object.entries(callRefusedByBoth))(
      "refuses %s as it loads too",
      (_case, { key, route }) => {
        expect(checkCall(key, route)).toThrow(DomainConfigError);
      },
    );

    it.each(Object.entries(callRefusedByTypes))(
      "leaves %s to the types, and createApp",
      (_case, { key, route }) => {
        expect(checkCall(key, route)).not.toThrow();
      },
    );

    it("says what is wrong with a call", () => {
      type Key = "GET /v1/notices/{noticeId}";

      expectTypeOf<
        ProblemAt<
          Key,
          (typeof callRefusedByTypes)["an operation the gateway does not have"]["route"],
          "call"
        >
      >().toEqualTypeOf<'operation "getNotise" not found, gateway "notices" has no such operation'>();
      expectTypeOf<
        ProblemAt<
          Key,
          (typeof callRefusedByBoth)["a gateway the domain does not declare"]["route"],
          "call"
        >
      >().toEqualTypeOf<'gateway "udp" not declared, must be a name the domain\'s gateways give'>();
      expectTypeOf<
        ProblemAt<
          Key,
          (typeof callRefusedByTypes)["an input field the operation does not take"]["route"],
          "call"
        >
      >().toEqualTypeOf<'input field "page" not taken by the operation, rename it or write a handler'>();
      expectTypeOf<
        ProblemAt<
          "GET /v1/notices",
          (typeof callRefusedByTypes)["an input field the operation needs left out"]["route"],
          "call"
        >
      >().toEqualTypeOf<'input field "noticeId" missing, the operation needs it from params, query or body'>();
      expectTypeOf<
        ProblemAt<
          "DELETE /v1/notices/{noticeId}",
          (typeof callRefusedByTypes)["a response with a schema to an operation with no data"]["route"],
          "responses"
        >
      >().toEqualTypeOf<"status 200 must be null, the operation answers with no data">();
    });

    it("compares a recursive schema with recursive data, eight levels down", () => {
      interface Tree {
        readonly name: string;
        readonly children: readonly Tree[];
      }

      interface TreeGateways {
        readonly trees: GatewayClientFactory<{
          readonly getTree: {
            readonly input: Record<string, never>;
            readonly response: {
              readonly ok: true;
              readonly outcome: "ok";
              readonly data: Tree;
            };
          };
        }>;
      }

      const TreeSchema = z.object({
        name: z.string(),
        get children() {
          return z.array(TreeSchema);
        },
      });

      const NumberNamedTree = z.object({
        name: z.number(),
        get children() {
          return z.array(NumberNamedTree);
        },
      });

      type TreeRefusedAt<Schema extends ZodType> = keyof RefinedRoutes<
        Record<
          "GET /v1/tree",
          {
            readonly call: "trees.getTree";
            readonly responses: { readonly 200: Schema };
          }
        >,
        TreeGateways
      >["GET /v1/tree"];

      expectTypeOf<TreeRefusedAt<typeof TreeSchema>>().toEqualTypeOf<never>();
      expectTypeOf<
        TreeRefusedAt<typeof NumberNamedTree>
      >().toEqualTypeOf<"responses">();
    });

    // While a call is being written, the editor works each route out as the plain RouteConfig.
    it("offers the gateways' operations where a call is not written out", () => {
      type Offered = RefinedRoutes<
        Record<"GET /v1/notices", RouteConfig>,
        Gateways
      >["GET /v1/notices"]["call"];

      type NotWrittenOut =
        Problem<'call not written out, must be "<gateway>.<operation>"'>;

      expectTypeOf<
        Exclude<Offered, NotWrittenOut>
      >().toEqualTypeOf<`notices.${keyof NoticesOperations}`>();
      expectTypeOf<Extract<Offered, NotWrittenOut>>().not.toBeNever();
    });
  });
});
