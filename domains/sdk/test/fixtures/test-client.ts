// A domain's tests call its routes through this client, which runs the whole of the app with no
// network: the caller step, routing, validation and the checks on what a handler returns. It
// sends a caller token as the Frontdoor would, unsigned, since a domain never verifies one.

import { CALLER_TOKEN_HEADER } from "@repo/platform-contract/headers";

import { createApp } from "../../src/runtime/app.ts";
import { appFetch, type Verbs, verbs } from "../../src/testing/send.ts";
import type { DomainConfig } from "../../src/types.ts";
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

export interface TestClient extends Verbs {
  /** Sends a request as it is, with the caller token added unless it has one. */
  readonly fetch: (request: Request) => Promise<Response>;
  /** Every line the domain has written, oldest first. */
  readonly lines: readonly LogLine[];
}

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

  const send = appFetch(createApp(domain, { destination }), remainingTimeMs);

  const token = unsignedCallerToken({ ...DEFAULT_CALLER, ...caller });

  const fetch = (request: Request) => {
    if (!request.headers.has(CALLER_TOKEN_HEADER)) {
      request.headers.set(CALLER_TOKEN_HEADER, token);
    }

    return send(request);
  };

  return { ...verbs(fetch), fetch, lines };
}
