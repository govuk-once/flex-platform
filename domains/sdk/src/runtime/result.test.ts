import type { CallResult } from "@govuk-once/flex-gateway-client/caller";
import { assert, describe, expect, expectTypeOf, it } from "vitest";
import { z } from "zod";

import type { ResponseSchemas } from "./result.ts";
import { ERROR_ANSWERS, responseFor, responseSchemas } from "./result.ts";

const schemas = responseSchemas({
  200: z.object({ id: z.string() }),
  204: null,
  404: z.object({ code: z.string() }),
});

describe("responseFor", () => {
  it("sends a declared status with its schema's output", async () => {
    const result = await responseFor(schemas, {
      status: 200,
      body: { id: "1", extra: true },
    });

    assert(result.kind === "response");

    expect(result.response.status).toBe(200);
    expect(await result.response.json()).toEqual({ id: "1" });
  });

  it("sends a status without a body, and a server error in the platform's body", async () => {
    const none = await responseFor(schemas, { status: 204 });

    const serverError = await responseFor(schemas, { status: 503 });

    assert(none.kind === "response");

    expect(none.response.body).toBeNull();
    expect(none.serverError).toBe(false);

    assert(serverError.kind === "response");

    expect(serverError.serverError).toBe(true);
    expect(await serverError.response.json()).toEqual({
      message: "Service unavailable",
      type: "server_error",
    });
  });

  it("checks a body with a schema whose refinements are async", async () => {
    const async = responseSchemas({
      200: z.object({
        id: z.string().refine((id) => Promise.resolve(id !== "")),
      }),
    });

    const sent = await responseFor(async, { status: 200, body: { id: "1" } });

    const refused = await responseFor(async, { status: 200, body: { id: "" } });

    expect(sent.kind).toBe("response");
    expect(refused).toEqual({
      kind: "problem",
      problem: "body: invalid, must match the schema for status 200",
    });
  });

  it("keeps a schema that throws apart from a body it refuses", async () => {
    const error = new Error("SYNTHETIC_SECRET");

    const throwing = responseSchemas({
      200: z.object({
        id: z.string().transform(() => {
          throw error;
        }),
      }),
    });

    expect(
      await responseFor(throwing, { status: 200, body: { id: "1" } }),
    ).toEqual({ kind: "failed", error });
  });

  it.each<[string, unknown, string]>([
    [
      "not an object",
      [200],
      "result: invalid type, must be an object of status and body",
    ],
    [
      "missing",
      undefined,
      "result: invalid type, must be an object of status and body",
    ],
    [
      "a field beyond status and body",
      { status: 200, body: { id: "1" }, headers: {} },
      "result: unknown field, must be one of: status, body",
    ],
    [
      "no status",
      { body: { id: "1" } },
      "status: invalid type, must be a number",
    ],
    [
      "a status that is text",
      { status: "200" },
      "status: invalid type, must be a number",
    ],
    [
      "a server error with a body",
      { status: 503, body: {} },
      "body: not allowed, status 503 is a server error",
    ],
    [
      "an undeclared status",
      { status: 401 },
      "status: 401 not declared, must be one of: 200, 204, 404, 500, 502, 503, 504",
    ],
    [
      "a body for a status without one",
      { status: 204, body: {} },
      "body: not allowed, status 204 has no body",
    ],
    [
      "a body its schema refuses",
      { status: 404, body: { code: 1 } },
      "body: invalid, must match the schema for status 404",
    ],
  ])("refuses %s", async (_case, result, problem) => {
    expect(await responseFor(schemas, result)).toEqual({
      kind: "problem",
      problem,
    });
  });

  it.each<[string, z.ZodType, unknown]>([
    ["a BigInt", z.object({ id: z.bigint() }), { id: 1n }],
    ["nothing", z.any(), undefined],
  ])("refuses a body JSON cannot write: %s", async (_case, schema, body) => {
    expect(
      await responseFor(responseSchemas({ 200: schema }), {
        status: 200,
        body,
      }),
    ).toEqual({
      kind: "problem",
      problem: "body: invalid, must be a value JSON can write",
    });
  });

  describe("a gateway's error envelope", () => {
    const declaredNull = responseSchemas({
      200: z.object({}),
      404: null,
      429: null,
    });

    const declaredWithSchema = responseSchemas({
      200: z.object({}),
      404: z.object({ code: z.string() }),
      429: z.object({ code: z.string() }),
    });

    const undeclared = responseSchemas({ 200: z.object({}) });

    function envelope(code: string, extra: object = {}): unknown {
      return { ok: false, error: { code }, ...extra };
    }

    it("names only codes a gateway answers with", () => {
      type ErrorCode = Extract<CallResult, { readonly code: unknown }>["code"];

      expectTypeOf<keyof typeof ERROR_ANSWERS>().toExtend<ErrorCode>();
      expect(Object.keys(ERROR_ANSWERS)).toEqual([
        "NOT_FOUND",
        "RATE_LIMITED",
        "UPSTREAM_TIMEOUT",
        "UPSTREAM_UNAVAILABLE",
      ]);
    });

    it.each<[string, string, ResponseSchemas, number]>([
      ["NOT_FOUND", "404 declared null", declaredNull, 404],
      ["NOT_FOUND", "404 declared with a schema", declaredWithSchema, 502],
      ["NOT_FOUND", "404 undeclared", undeclared, 502],
      ["RATE_LIMITED", "429 declared null", declaredNull, 429],
      ["RATE_LIMITED", "429 declared with a schema", declaredWithSchema, 502],
      ["RATE_LIMITED", "429 undeclared", undeclared, 502],
      ["UPSTREAM_TIMEOUT", "any route", declaredNull, 504],
      ["UPSTREAM_UNAVAILABLE", "any route", declaredNull, 503],
      ["UPSTREAM_REJECTED", "any route", declaredNull, 502],
      ["UNAUTHENTICATED", "any route", declaredNull, 502],
      ["INTERNAL", "any route", declaredNull, 502],
      // A code a newer client knows, and a name every object inherits.
      ["ADDED_LATER", "any route", declaredNull, 502],
      ["constructor", "any route", declaredNull, 502],
    ])("of %s, on %s, is a %i", async (code, _route, schemas, status) => {
      const result = await responseFor(schemas, envelope(code));

      assert(result.kind === "response");

      expect(result.response.status).toBe(status);
      expect(result.serverError).toBe(status >= 500);

      if (status >= 500) {
        expect(await result.response.json()).toMatchObject({
          type: "server_error",
        });
      } else {
        expect(result.response.body).toBeNull();
      }
    });

    it("ignores the envelope's meta", async () => {
      const result = await responseFor(
        declaredNull,
        envelope("NOT_FOUND", { meta: { requestId: "abc" } }),
      );

      assert(result.kind === "response");

      expect(result.response.status).toBe(404);
    });

    it.each<[string, unknown]>([
      ["no error", { ok: false }],
      ["an error that is not an object", { ok: false, error: "NOT_FOUND" }],
      ["a code that is not text", { ok: false, error: { code: 404 } }],
      [
        "an inherited code",
        { ok: false, error: Object.create({ code: "NOT_FOUND" }) as object },
      ],
    ])("refuses an envelope with %s", async (_case, result) => {
      expect(await responseFor(declaredNull, result)).toEqual({
        kind: "problem",
        problem:
          "error: invalid type, must be a gateway's error envelope as its call answered it",
      });
    });

    it("refuses a success envelope, which is the handler's to answer", async () => {
      expect(
        await responseFor(declaredNull, { ok: true, outcome: "ok", data: {} }),
      ).toEqual({
        kind: "problem",
        problem: "result: unknown field, must be one of: status, body",
      });
    });
  });
});
