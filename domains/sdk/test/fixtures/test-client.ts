// A domain's tests call its routes through this client, which runs the whole of the app with no
// network: the caller step, routing, validation and the checks on what a handler returns. It
// sends a caller token as the Frontdoor would, unsigned, since a domain never verifies one.

import { CALLER_TOKEN_HEADER, MEDIA_TYPE_JSON } from "../../src/http.ts";
import { createApp } from "../../src/runtime/app.ts";
import type { DomainConfig } from "../../src/types.ts";
import { toAppRequest } from "./app-request.ts";
import type { LogLine } from "./captured-logs.ts";
import { captureLogs } from "./captured-logs.ts";

export interface TestCaller {
  readonly pairwiseId: string;
  readonly pushId: string;
  /** The gateways whose mocks a test user chose, as the Frontdoor signs them. */
  readonly mockGateways?: readonly string[];
}

export interface TestClientOptions {
  /** Who the requests are from. */
  readonly caller?: Partial<TestCaller>;
  /** How long each request has, as Lambda would report it. */
  readonly remainingTimeMs?: number;
}

// Functions rather than methods, so a test can take one from the client and call it alone.
export interface TestClient {
  readonly get: (path: string) => Promise<Response>;
  readonly delete: (path: string) => Promise<Response>;
  readonly post: (path: string, body?: unknown) => Promise<Response>;
  readonly put: (path: string, body?: unknown) => Promise<Response>;
  readonly patch: (path: string, body?: unknown) => Promise<Response>;
  /** Sends a request as it is, with the caller token added unless it has one. */
  readonly fetch: (request: Request) => Promise<Response>;
  /** Every line the domain has written, oldest first. */
  readonly lines: readonly LogLine[];
}

const ORIGIN = "https://domain.example";

const DEFAULT_CALLER: TestCaller = {
  pairwiseId: "test-user",
  pushId: "test-push-id",
};

const encodeSegment = (value: object) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");

/** A caller token for `caller`, in the form the Frontdoor sends, and unsigned. */
export function unsignedCallerToken(
  caller: TestCaller & { readonly jti?: unknown } = DEFAULT_CALLER,
): string {
  return [
    encodeSegment({ alg: "none" }),
    encodeSegment(caller),
    "unsigned",
  ].join(".");
}

export function createTestClient(
  domain: DomainConfig,
  { caller = {}, remainingTimeMs = 10_000 }: TestClientOptions = {},
): TestClient {
  const { lines, destination } = captureLogs();

  const app = createApp(domain, { destination });

  const token = unsignedCallerToken({ ...DEFAULT_CALLER, ...caller });

  // The first request is cold, as a function's first is when the request starts it.
  let first = true;

  const fetch = async (request: Request) => {
    if (!request.headers.has(CALLER_TOKEN_HEADER)) {
      request.headers.set(CALLER_TOKEN_HEADER, token);
    }

    const appRequest = await toAppRequest(request);

    const coldStart = first;

    first = false;

    return app.handle(() => appRequest, { remainingTimeMs, coldStart });
  };

  const send = (method: string, path: string, body?: unknown) =>
    fetch(
      new Request(new URL(path, ORIGIN), {
        method,
        ...(body === undefined
          ? {}
          : {
              body: JSON.stringify(body),
              headers: { "content-type": MEDIA_TYPE_JSON },
            }),
      }),
    );

  return {
    get: (path) => send("GET", path),
    delete: (path) => send("DELETE", path),
    post: (path, body) => send("POST", path, body),
    put: (path, body) => send("PUT", path, body),
    patch: (path, body) => send("PATCH", path, body),
    fetch,
    lines,
  };
}
