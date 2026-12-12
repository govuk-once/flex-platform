// A pipeline's request body: a short JSON object, holding only the fields its route names.

import type { FunctionUrlEvent } from "@repo/lambda-function";
import { ownFields } from "@repo/utils/own-fields";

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
  return ownFields(parsed, allowed) ?? "body";
}

function bodyText(event: FunctionUrlEvent): string | undefined {
  if (event.body === undefined) return undefined;
  return event.isBase64Encoded === true
    ? Buffer.from(event.body, "base64").toString("utf8")
    : event.body;
}
