// AWS Signature Version 4 over a forwarded request, for a domain's API, which checks it with IAM
// authorisation. The credentials are the function's role's, which Lambda rotates and gives each
// invocation in its reserved environment variables; there is no secret to keep.

import type { Credentials } from "@repo/lambda-function";
import {
  CALLER_TOKEN_HEADER,
  CORRELATION_ID_HEADER,
  UNSEALED_HEADER,
} from "@repo/platform-contract/headers";
import { Hash } from "@smithy/hash-node";
import { SignatureV4 } from "@smithy/signature-v4";

/** Every domain's API is in the platform's home region. */
export const SIGNING_REGION = "eu-west-2";

const SERVICE = "execute-api";

// The only headers the signature covers, besides the host and its own. CloudFront adds and
// changes headers after the function returns (`Via`, `X-Forwarded-For`), so a signature over
// those would fail at the origin. Each is signed only when it has one value, so what is signed is
// exactly what is sent. The caller token's header and the unsealed value's are the function's own.
export const SIGNED_HEADERS = [
  "accept",
  "content-type",
  CORRELATION_ID_HEADER,
  CALLER_TOKEN_HEADER,
  UNSEALED_HEADER,
];

// A query name an object literal reads as its prototype. The signer canonicalises a query through
// an ordinary object, so it would leave the name out of the signature while the request still
// carried it, and the origin would refuse the request.
const PROTOTYPE_NAME = "__proto__";

// Signature Version 4's own query names, whatever their case. The signer leaves `X-Amz-Signature`
// out of the signature, as it would the prototype's name, and the others are how a request is
// signed in its query, which this one is not.
const SIGNING_NAME_PREFIX = "x-amz-";

export type UnsignableQueryReason = "malformed" | "unsignable_name";

/**
 * A query the caller sent that no signature can cover: an escape that decodes to nothing, or a
 * name the signer leaves out. The caller's fault, so it holds a fixed reason and none of the query.
 */
export class UnsignableQuery extends Error {
  constructor(readonly reason: UnsignableQueryReason) {
    super(`The query cannot be signed: ${reason}`);
  }
}

export interface RequestToSign {
  readonly method: string;
  readonly host: string;
  /** The path as it is sent, escapes and all. */
  readonly path: string;
  /** The query as CloudFront gives it, without the `?`. */
  readonly querystring: string;
  /** The headers the signature covers, by lowercase name, the host aside. */
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
}

/** The headers that carry the signature, to set on the request. */
export type SignatureHeaders = Readonly<Record<string, string>>;

export type SignRequest = (request: RequestToSign) => Promise<SignatureHeaders>;

/** `credentials` is called for each request, since the role's credentials are rotated. */
export function createRequestSigner(
  credentials: () => Credentials,
): SignRequest {
  return async (request) => {
    const signer = new SignatureV4({
      service: SERVICE,
      region: SIGNING_REGION,
      credentials: credentials(),
      sha256: Hash.bind(null, "sha256"),
      // The body's hash is signed either way. An API Gateway stage doesn't ask for it in a header.
      applyChecksum: false,
    });
    const signed = await signer.sign({
      method: request.method,
      protocol: "https:",
      hostname: request.host,
      path: request.path,
      query: parseQuery(request.querystring),
      headers: { ...request.headers, host: request.host },
      body: request.body,
    });
    const headers = new Map(
      Object.entries(signed.headers).map(([name, value]) => [
        name.toLowerCase(),
        value,
      ]),
    );
    return Object.fromEntries(
      ["authorization", "x-amz-date", "x-amz-security-token"].flatMap(
        (name) => {
          const value = headers.get(name);
          return value === undefined ? [] : [[name, value]];
        },
      ),
    );
  };
}

// The query decoded once, as API Gateway reads it to check a signature: a "+" is a space, as in a
// form (the SigV4 probe, 15 October 2026, saw `a=x+y` canonicalised as `a=x%20y`). A name that
// repeats keeps every value.
function parseQuery(querystring: string): Record<string, string | string[]> {
  const query: Record<string, string | string[]> = {};
  for (const pair of querystring.split("&")) {
    if (pair === "") continue;
    const [name, value] = splitPair(pair);
    if (isUnsignableName(name)) throw new UnsignableQuery("unsignable_name");
    const existing = Object.hasOwn(query, name) ? query[name] : undefined;
    if (existing === undefined) query[name] = value;
    else if (Array.isArray(existing)) existing.push(value);
    else query[name] = [existing, value];
  }
  return query;
}

// A decoded name the signer would leave out, or one that is Signature Version 4's own.
function isUnsignableName(name: string): boolean {
  return (
    name === PROTOTYPE_NAME ||
    name.toLowerCase().startsWith(SIGNING_NAME_PREFIX)
  );
}

function splitPair(pair: string): [name: string, value: string] {
  const equals = pair.indexOf("=");
  if (equals === -1) return [decodeQuery(pair), ""];
  return [
    decodeQuery(pair.slice(0, equals)),
    decodeQuery(pair.slice(equals + 1)),
  ];
}

function decodeQuery(text: string): string {
  try {
    return decodeURIComponent(text.replaceAll("+", " "));
  } catch {
    throw new UnsignableQuery("malformed");
  }
}
