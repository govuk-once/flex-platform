// A `Request` as the app takes it: what the harness sends, and what a test writes in full.

import type { AppRequest } from "../runtime/app.ts";

export async function toAppRequest(request: Request): Promise<AppRequest> {
  const { pathname, searchParams } = new URL(request.url);

  const query = new Map<string, string | readonly string[]>();

  for (const name of searchParams.keys()) {
    const values = searchParams.getAll(name);

    const [first = "", ...rest] = values;

    query.set(name, rest.length === 0 ? first : values);
  }

  return {
    method: request.method,
    path: pathname,
    query,
    headers: new Map(request.headers),
    body: await request.text(),
  };
}
