import { describe, expect, expectTypeOf, it } from "vitest";
import { z } from "zod";

import type { Todo, TodoError } from "../test/fixtures/schemas.ts";
import type { StoreClient } from "../test/fixtures/store.ts";
import type {
  Handler,
  RequestContext,
  RouteContext,
  RouteContextOf,
  RouteResult,
  RouteResultOf,
} from "./handler.ts";
import type { RegisteredRouteKey } from "./register.ts";

// The fixture's domain is registered for the whole program, by its `declare module`, so these
// look its routes up by key.
describe("Handler", () => {
  it("gives each handler the parts its route declares, and nothing else", () => {
    expectTypeOf<{
      [Key in RegisteredRouteKey]: Exclude<
        keyof RouteContext<Key>,
        keyof RequestContext
      >;
    }>().toEqualTypeOf<{
      "GET /v1/todos": "query";
      "GET /v1/todos/{id}": "params";
      "POST /v1/todos": "body";
      "PATCH /v1/todos/{id}": "params" | "body";
      "DELETE /v1/todos/{id}": "params";
    }>();

    expectTypeOf<RouteContext<"GET /v1/todos">["query"]>().toEqualTypeOf<{
      done?: boolean | undefined;
    }>();
    expectTypeOf<RouteContext<"GET /v1/todos/{id}">["params"]>().toEqualTypeOf<{
      id: string;
    }>();
    expectTypeOf<RouteContext<"POST /v1/todos">["body"]>().toEqualTypeOf<{
      title: string;
    }>();
    expectTypeOf<
      RouteContext<"PATCH /v1/todos/{id}">["params"]
    >().toEqualTypeOf<{ id: string }>();
    expectTypeOf<RouteContext<"PATCH /v1/todos/{id}">["body"]>().toEqualTypeOf<{
      title?: string | undefined;
      done?: boolean | undefined;
    }>();
  });

  it("gives a handler the unsealed value its route declares, as its schema outputs it", () => {
    // Read as JSON, then transformed, as a body may be.
    type JsonSchema = z.ZodPipe<
      z.ZodObject<{ linkId: z.ZodString }>,
      z.ZodTransform<{ id: string }, { linkId: string }>
    >;

    interface JsonRoute {
      readonly sealed: { readonly json: JsonSchema };
    }

    interface TextRoute {
      readonly sealed: { readonly text: z.ZodString };
    }

    expectTypeOf<RouteContextOf<JsonRoute>["unsealed"]>().toEqualTypeOf<{
      id: string;
    }>();
    expectTypeOf<
      RouteContextOf<TextRoute>["unsealed"]
    >().toEqualTypeOf<string>();
    expectTypeOf<RouteContext<"GET /v1/todos">>().not.toHaveProperty(
      "unsealed",
    );
  });

  it("gives every handler a log instance, the deadline's signal and its gateways, and nothing of the caller", () => {
    expectTypeOf<keyof RequestContext>().toEqualTypeOf<
      "log" | "signal" | "gateways"
    >();
    // Each gateway's client, as its function makes it, under the name the configuration gives it.
    expectTypeOf<RouteContext<"GET /v1/todos">["gateways"]>().toEqualTypeOf<{
      readonly store: StoreClient;
    }>();
    expectTypeOf<RouteContext<"GET /v1/todos">>().toExtend<RequestContext>();
  });

  it("lets any handler answer with a server error, which no route declares", () => {
    expectTypeOf<{
      status: 500 | 502 | 503 | 504;
    }>().toExtend<RouteResult<RegisteredRouteKey>>();
    expectTypeOf<{ status: 501 }>().not.toExtend<
      RouteResult<"GET /v1/todos">
    >();
    expectTypeOf<{ status: 502; body: TodoError }>().not.toExtend<
      RouteResult<"GET /v1/todos/{id}">
    >();
  });

  it("holds each handler to the results its route declares", () => {
    expectTypeOf<{ status: 200; body: Todo }>().toExtend<
      RouteResult<"GET /v1/todos/{id}">
    >();
    expectTypeOf<{ status: 201; body: Todo }>().not.toExtend<
      RouteResult<"GET /v1/todos/{id}">
    >();
    expectTypeOf<{ status: 204 }>().toExtend<
      RouteResult<"PATCH /v1/todos/{id}">
    >();
    expectTypeOf<{ status: 204; body: object }>().not.toExtend<
      RouteResult<"PATCH /v1/todos/{id}">
    >();
  });

  it("takes a failure the route declares as it takes a success", () => {
    expectTypeOf<{ status: 404; body: TodoError }>().toExtend<
      RouteResult<"GET /v1/todos/{id}">
    >();
    expectTypeOf<{ status: 404 }>().not.toExtend<
      RouteResult<"GET /v1/todos/{id}">
    >();
    expectTypeOf<{ status: 409; body: TodoError }>().not.toExtend<
      RouteResult<"GET /v1/todos/{id}">
    >();
    expectTypeOf<{ status: 404 }>().toExtend<
      RouteResult<"DELETE /v1/todos/{id}">
    >();
  });

  it("reads a request as the schema's output and a response as its input", () => {
    const DueSchema = z.object({
      due: z.iso.datetime().transform((value) => new Date(value)),
    });

    interface DueRoute {
      readonly body: typeof DueSchema;
      readonly responses: { readonly 200: typeof DueSchema };
    }

    expectTypeOf<RouteContextOf<DueRoute>["body"]>().toEqualTypeOf<{
      due: Date;
    }>();
    expectTypeOf<{ status: 200; body: { due: string } }>().toExtend<
      RouteResultOf<DueRoute>
    >();
    expectTypeOf<{ status: 200; body: { due: Date } }>().not.toExtend<
      RouteResultOf<DueRoute>
    >();
    expect(DueSchema.parse({ due: "2026-11-18T09:00:00Z" }).due).toBeInstanceOf(
      Date,
    );
  });

  it("lets a handler return a gateway's error envelope, but never its success", () => {
    expectTypeOf<{
      ok: false;
      error: { code: "NOT_FOUND" };
      meta: { requestId: string };
    }>().toExtend<RouteResult<"GET /v1/todos/{id}">>();
    // A code a newer client adds.
    expectTypeOf<{ ok: false; error: { code: string } }>().toExtend<
      RouteResult<"GET /v1/todos">
    >();
    expectTypeOf<{ ok: true; outcome: "ok"; data: Todo }>().not.toExtend<
      RouteResult<"GET /v1/todos/{id}">
    >();
    expectTypeOf<{ ok: false; error: { code: 404 } }>().not.toExtend<
      RouteResult<"GET /v1/todos/{id}">
    >();
  });

  it("accepts an async handler", () => {
    expectTypeOf<
      (
        context: RouteContext<"POST /v1/todos">,
      ) => Promise<{ status: 201; body: Todo }>
    >().toExtend<Handler<"POST /v1/todos">>();
  });
});
