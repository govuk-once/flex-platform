// What a handler returned, turned into its response: a status its route declares, with a body its
// schema takes, a server error with no body, or a gateway's error envelope, answered by its code.
// The body sent is the schema's output, so a field the schema does not declare never leaves.
// Anything else is a mistake in the handler, which the SDK answers for.
//
// A problem is written as `<field>: <problem>, <fix>`, as checkDomain writes one. It names no
// value from the result but its status, since a body can hold a caller's data. A response schema
// that throws is the schema's failure, not the handler's, and is kept apart.

import type { CallResult } from "@govuk-once/flex-gateway-client/caller";
import { isRecord } from "@repo/utils/is-record";
import { ownValue } from "@repo/utils/own-value";
import type { ZodType } from "zod";

import type { ServerErrorStatusCode } from "../http.ts";
import { SERVER_ERROR_STATUS_CODES } from "../http.ts";
import { jsonResponse, platformErrorResponse } from "./responses.ts";
import { runSchema } from "./run-schema.ts";

// A Map, since the status comes from the handler at request time.
export type ResponseSchemas = ReadonlyMap<number, ZodType | null>;

export type CheckedResult =
  | {
      readonly kind: "response";
      readonly response: Response;
      readonly serverError: boolean;
    }
  | { readonly kind: "problem"; readonly problem: string }
  | { readonly kind: "failed"; readonly error: unknown };

const RESULT_FIELDS: ReadonlySet<string> = new Set(["status", "body"]);

const SERVER_ERRORS: ReadonlySet<number> = new Set(SERVER_ERROR_STATUS_CODES);

function isServerError(status: number): status is ServerErrorStatusCode {
  return SERVER_ERRORS.has(status);
}

export function responseSchemas(
  responses: Readonly<Record<string, ZodType | null | undefined>>,
): ResponseSchemas {
  return new Map(
    Object.entries(responses).map(([status, schema]) => [
      Number(status),
      schema ?? null,
    ]),
  );
}

function problem(text: string): CheckedResult {
  return { kind: "problem", problem: text };
}

function allowedStatuses(schemas: ResponseSchemas): string {
  return [...schemas.keys(), ...SERVER_ERROR_STATUS_CODES]
    .sort((left, right) => left - right)
    .join(", ");
}

// The body's text, or undefined for a value JSON cannot write, such as a BigInt or an object that
// holds itself.
function toJson(value: unknown): string | undefined {
  try {
    const text: unknown = JSON.stringify(value);

    return typeof text === "string" ? text : undefined;
  } catch {
    return undefined;
  }
}

type ErrorCode = Extract<CallResult, { readonly code: unknown }>["code"];

// A status a route may declare `null` to answer a code with, or a server error.
type ErrorAnswer =
  { readonly declared: 404 | 429 } | { readonly status: ServerErrorStatusCode };

// The answer to a gateway's error code. Never a 401 or a 403, which the app reads as an expired
// token. A 404 or a 429 is sent only when the route declares it `null`, since the SDK cannot write
// the domain's own body. Any other code, one this SDK does not know included, is the gateway's
// failure. Read with ownValue, since the code comes from the gateway at request time.
export const ERROR_ANSWERS = {
  NOT_FOUND: { declared: 404 },
  RATE_LIMITED: { declared: 429 },
  UPSTREAM_TIMEOUT: { status: 504 },
  UPSTREAM_UNAVAILABLE: { status: 503 },
} as const satisfies Partial<Record<ErrorCode, ErrorAnswer>>;

function serverErrorResponse(status: ServerErrorStatusCode): CheckedResult {
  return {
    kind: "response",
    response: platformErrorResponse(status),
    serverError: true,
  };
}

// The caller never sees the code. The gateway call's own line already logs it, by operation.
function gatewayErrorResponse(
  schemas: ResponseSchemas,
  result: Readonly<Record<string, unknown>>,
): CheckedResult {
  const error = ownValue(result, "error");

  const code = isRecord(error) ? ownValue(error, "code") : undefined;

  if (typeof code !== "string") {
    return problem(
      "error: invalid type, must be a gateway's error envelope as its call answered it",
    );
  }

  const answer = ownValue<ErrorAnswer>(ERROR_ANSWERS, code) ?? {
    status: 502,
  };

  if ("status" in answer) return serverErrorResponse(answer.status);

  return schemas.get(answer.declared) === null
    ? {
        kind: "response",
        response: new Response(null, { status: answer.declared }),
        serverError: false,
      }
    : serverErrorResponse(502);
}

export async function responseFor(
  schemas: ResponseSchemas,
  result: unknown,
): Promise<CheckedResult> {
  if (!isRecord(result)) {
    return problem(
      "result: invalid type, must be an object of status and body",
    );
  }

  // A gateway's error envelope, before the check for unknown fields, since it may carry `meta`,
  // which is ignored. A success envelope is a mistake, refused as any other unknown field is.
  if (ownValue(result, "ok") === false) {
    return gatewayErrorResponse(schemas, result);
  }

  // Any other field would be dropped without a word, such as headers a handler expects to be sent.
  // Its name is not written, as a handler may build one from a request.
  if (Object.keys(result).some((field) => !RESULT_FIELDS.has(field))) {
    return problem(
      `result: unknown field, must be one of: ${[...RESULT_FIELDS].join(", ")}`,
    );
  }

  const { status, body } = result;

  if (typeof status !== "number") {
    return problem("status: invalid type, must be a number");
  }

  if (isServerError(status)) {
    return body === undefined
      ? serverErrorResponse(status)
      : problem(`body: not allowed, status ${status} is a server error`);
  }

  const schema = schemas.get(status);

  if (schema === undefined) {
    return problem(
      `status: ${status} not declared, must be one of: ${allowedStatuses(schemas)}`,
    );
  }

  if (schema === null) {
    return body === undefined
      ? {
          kind: "response",
          response: new Response(null, { status }),
          serverError: false,
        }
      : problem(`body: not allowed, status ${status} has no body`);
  }

  const checked = await runSchema(schema, body);

  if (checked.kind === "failed") return checked;

  if (checked.kind === "refused") {
    return problem(`body: invalid, must match the schema for status ${status}`);
  }

  const text = toJson(checked.data);

  if (text === undefined) {
    return problem("body: invalid, must be a value JSON can write");
  }

  return {
    kind: "response",
    response: jsonResponse(status, text),
    serverError: false,
  };
}
