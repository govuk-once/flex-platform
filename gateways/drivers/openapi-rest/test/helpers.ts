import type {
  DriverContext,
  DriverLogFields,
  SecretObject,
  SecretProvider,
  UpstreamAttempt,
  UpstreamResult,
} from "@repo/gateway-core";
import { assert } from "vitest";

export interface CapturedRequest {
  readonly url: string;
  readonly init: RequestInit;
}

export interface FakeFetch {
  readonly fetch: typeof fetch;
  readonly calls: CapturedRequest[];
}

// Records each request and answers with the given responder. Never touches the network.
export function fakeFetch(
  respond: (req: CapturedRequest) => Response | Promise<Response>,
): FakeFetch {
  const calls: CapturedRequest[] = [];
  const impl: typeof fetch = (input, init) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const req = { url, init: init ?? {} };
    calls.push(req);
    return Promise.resolve(respond(req));
  };
  return { fetch: impl, calls };
}

export function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export const UNREAD_UPSTREAM_ATTEMPT: UpstreamAttempt = {
  answeredWith: () => undefined,
  replayed: () => undefined,
  credentialsRefused: () => undefined,
};

// A context that runs the attempt once with a live signal and applies no timeout, and keeps
// what the driver reported beside its result, and of each attempt, for a test to read.
export function passthroughContext(): DriverContext & {
  attempts: number;
  answers: UpstreamResult[];
  replays: number;
  refusals: number;
  reported: Map<string, unknown>;
  logged: { level: string; message: string; fields?: DriverLogFields }[];
} {
  const logged: { level: string; message: string; fields?: DriverLogFields }[] =
    [];
  const line =
    (level: string) =>
    (message: string, fields?: DriverLogFields): void => {
      logged.push({
        level,
        message,
        ...(fields === undefined ? {} : { fields }),
      });
    };
  const ctx = {
    caller: {
      pairwiseId: "mock-pairwise-id",
      service: "app",
      pushId: "mock-push-id",
    },
    attempts: 0,
    answers: [] as UpstreamResult[],
    replays: 0,
    refusals: 0,
    reported: new Map<string, unknown>(),
    logged,
    log: { info: line("info"), warn: line("warn") },
    upstream<T>(
      fn: (signal: AbortSignal, attempt: UpstreamAttempt) => Promise<T>,
    ): Promise<T> {
      ctx.attempts += 1;
      return fn(new AbortController().signal, {
        answeredWith: (result) => {
          ctx.answers.push(result);
        },
        replayed: () => {
          ctx.replays += 1;
        },
        credentialsRefused: () => {
          ctx.refusals += 1;
        },
      });
    },
    meta(name: string, value: unknown): void {
      ctx.reported.set(name, value);
    },
  };
  return ctx;
}

export function headerOf(
  req: CapturedRequest | undefined,
  name: string,
): string | null {
  assert(req, "No request was sent");
  return new Headers(req.init.headers).get(name);
}

export interface FakeSecret {
  readonly provider: SecretProvider;
  // How many times get() has been called.
  readonly reads: () => number;
  // How many of those asked for a fresh copy from the store.
  readonly freshReads: () => number;
  // Serves a new value from the next get(), as a rotation seen after the cache age would.
  rotate(value: unknown): void;
  // Makes every get() reject until the next rotate(), as a failed read would.
  fail(error: Error): void;
}

// A secret provider under the test's control. Every get() answers with the current state, so
// a rotation or a failure is seen by the next request without recreating anything.
export function fakeSecret(value: unknown): FakeSecret {
  let current = value as SecretObject;
  let error: Error | undefined;
  let reads = 0;
  let freshReads = 0;
  return {
    provider: {
      get(options) {
        reads += 1;
        if (options?.fresh === true) freshReads += 1;
        return error === undefined
          ? Promise.resolve(current)
          : Promise.reject(error);
      },
    },
    reads: () => reads,
    freshReads: () => freshReads,
    rotate(nextValue) {
      current = nextValue as SecretObject;
      error = undefined;
    },
    fail(nextError) {
      error = nextError;
    },
  };
}
