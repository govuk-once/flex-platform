// How the SDK's two test clients, the published harness and the SDK's own, send a domain's
// requests: to its app in this process, as its function hands them over.

import { MEDIA_TYPE_JSON } from "../http.ts";
import type { App } from "../runtime/app.ts";
import { toAppRequest } from "./app-request.ts";

const ORIGIN = "https://domain.test";

// Functions rather than methods, so a test can take one from the client and call it alone.
export interface Verbs {
  readonly get: (path: string) => Promise<Response>;
  readonly delete: (path: string) => Promise<Response>;
  readonly post: (path: string, body?: unknown) => Promise<Response>;
  readonly put: (path: string, body?: unknown) => Promise<Response>;
  readonly patch: (path: string, body?: unknown) => Promise<Response>;
}

export type Fetch = (request: Request) => Promise<Response>;

/** Sends each request to `app`, with `remainingTimeMs` to answer it. */
export function appFetch(app: App, remainingTimeMs: number): Fetch {
  // The first request is cold, as a function's first is when the request starts it.
  let first = true;

  return async (request) => {
    const appRequest = await toAppRequest(request);

    const coldStart = first;

    first = false;

    return app.handle(() => appRequest, { remainingTimeMs, coldStart });
  };
}

/** A function for each method, each building its request and sending it with `fetch`. */
export function verbs(fetch: Fetch): Verbs {
  const send = (method: string, path: string) =>
    fetch(new Request(new URL(path, ORIGIN), { method }));

  // The Frontdoor refuses a POST, PUT or PATCH that doesn't say it is JSON, with a body or
  // without, so these say so whether or not they send one.
  const sendJson = (method: string, path: string, body: unknown) =>
    fetch(
      new Request(new URL(path, ORIGIN), {
        method,
        headers: { "content-type": MEDIA_TYPE_JSON },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );

  return {
    get: (path) => send("GET", path),
    delete: (path) => send("DELETE", path),
    post: (path, body) => sendJson("POST", path, body),
    put: (path, body) => sendJson("PUT", path, body),
    patch: (path, body) => sendJson("PATCH", path, body),
  };
}
