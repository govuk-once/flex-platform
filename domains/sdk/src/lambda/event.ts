// A domain's function sits behind its API's Lambda proxy integration, a REST API's: its event is
// payload format 1.0. This turns the event into the app's request, and the app's `Response` into
// the integration's result. It refuses nothing: whether a request can be answered is the app's to
// decide, which is why its path is handed on as it arrived.
//
// API Gateway is taken to send the path as the caller did, still percent-encoded, which its
// documentation does not say. Query values arrive decoded.

import type { AppRequest } from "../runtime/app.ts";
import type { SentParameters } from "../runtime/parameter-reader.ts";

export interface ProxyEvent {
  readonly httpMethod: string;
  readonly path: string;
  readonly multiValueHeaders?: Readonly<
    Record<string, readonly string[] | undefined>
  > | null;
  readonly multiValueQueryStringParameters?: Readonly<
    Record<string, readonly string[] | undefined>
  > | null;
  readonly body?: string | null;
  readonly isBase64Encoded?: boolean;
  readonly requestContext?: {
    /** When API Gateway received the request, in epoch milliseconds. */
    readonly requestTimeEpoch?: number;
    /** API Gateway's ID for the request, the `requestId` in the API's access log. */
    readonly requestId?: string;
  };
}

export interface ProxyResult {
  readonly statusCode: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly isBase64Encoded: false;
}

function queryFrom({
  multiValueQueryStringParameters,
}: ProxyEvent): SentParameters {
  const query = new Map<string, string | readonly string[]>();

  for (const [name, values = []] of Object.entries(
    multiValueQueryStringParameters ?? {},
  )) {
    const [first, ...rest] = values;

    if (first !== undefined)
      query.set(name, rest.length === 0 ? first : values);
  }

  return query;
}

// Every value of a header sent more than once is kept, so a second caller token is never dropped.
function headersFrom({
  multiValueHeaders,
}: ProxyEvent): ReadonlyMap<string, string> {
  const headers = new Map<string, string>();

  for (const [sentName, values = []] of Object.entries(
    multiValueHeaders ?? {},
  )) {
    const name = sentName.toLowerCase();

    for (const value of values) {
      const held = headers.get(name);

      const trimmed = value.trim();

      headers.set(name, held === undefined ? trimmed : `${held}, ${trimmed}`);
    }
  }

  return headers;
}

// Decoded even where it arrives as text, which drops a byte order mark JSON would be refused for.
function bodyFrom({ body, isBase64Encoded }: ProxyEvent): string {
  const encoding = isBase64Encoded === true ? "base64" : "utf8";

  return new TextDecoder().decode(Buffer.from(body ?? "", encoding));
}

export function appRequestFrom(event: ProxyEvent): AppRequest {
  return {
    method: event.httpMethod,
    path: event.path,
    query: queryFrom(event),
    headers: headersFrom(event),
    body: bodyFrom(event),
  };
}

export async function proxyResultFrom(
  response: Response,
): Promise<ProxyResult> {
  return {
    statusCode: response.status,
    headers: Object.fromEntries(response.headers),
    body: await response.text(),
    isBase64Encoded: false,
  };
}
