// A pipeline's request body: a short JSON object, holding only the fields its route names.

import type { FunctionUrlEvent } from "./types.ts";

// Every body is at most a few short fields. Far longer is not one.
const MAX_BODY_LENGTH = 1024;

// The body's fields, if it is a JSON object of short length that names no others.
export function fieldsOf(
  event: FunctionUrlEvent,
  allowed: ReadonlySet<string>,
): ReadonlyMap<string, unknown> | "body" {
  const body = bodyText(event);
  if (body === undefined || body.length > MAX_BODY_LENGTH) return "body";

  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return "body";
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return "body";
  }
  // Own fields only: `JSON.parse` gives an object whose prototype answers to other names.
  const fields = new Map<string, unknown>(Object.entries(parsed));
  if ([...fields.keys()].some((name) => !allowed.has(name))) return "body";
  return fields;
}

function bodyText(event: FunctionUrlEvent): string | undefined {
  if (event.body === undefined) return undefined;
  return event.isBase64Encoded === true
    ? Buffer.from(event.body, "base64").toString("utf8")
    : event.body;
}
