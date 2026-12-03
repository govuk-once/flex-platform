// A stand-in for the network, shared by the tests: answers each request in turn, and records
// what was sent.

import { assert } from "vitest";

import type { Options } from "../src/api.js";
import { jobTokens } from "../src/token.js";
import { tokenWith } from "./token.ts";

export const API = "https://shared.example/ci";
export const TOKEN_REQUEST_URL =
  "https://actions.example/token?api-version=2.0";
// Stand-ins. The job's token is good for the first hour of the tests' clock, as a token GitHub
// issues is good for minutes. So GitHub is asked for it once, however many requests follow.
export const REQUEST_TOKEN = "SYNTHETIC_REQUEST_TOKEN";
export const JOB_TOKEN = tokenWith({ environment: "development", exp: 3600 });

export interface Sent {
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: string | undefined;
  readonly redirect: RequestInit["redirect"];
}

/** An answer, or an error for a request that failed. */
export type Answer = Response | Error;

export function json(status: number, body: unknown, headers = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

export function network(answers: readonly Answer[]) {
  const sent: Sent[] = [];
  const remaining = [...answers];
  const fake: typeof fetch = (input, init) => {
    sent.push({
      url: addressOf(input),
      method: init?.method ?? "GET",
      headers: Object.fromEntries(new Headers(init?.headers)),
      body: textOf(init?.body),
      redirect: init?.redirect,
    });
    const answer = remaining.shift();
    assert(answer !== undefined, "an unexpected request");
    return answer instanceof Error
      ? Promise.reject(answer)
      : Promise.resolve(answer);
  };
  return { fetch: fake, sent };
}

function addressOf(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === "string") return input;
  return input instanceof URL ? input.href : input.url;
}

function textOf(body: RequestInit["body"]): string | undefined {
  if (typeof body === "string") return body;
  return body instanceof Uint8Array ? Buffer.from(body).toString() : undefined;
}

/** The job's tokens, asked of the stand-in network. The clock stays at 0 unless a test moves it. */
export function tokens(fake: typeof fetch, now = () => 0) {
  return jobTokens({
    api: API,
    tokenRequestUrl: TOKEN_REQUEST_URL,
    tokenRequestToken: REQUEST_TOKEN,
    fetch: fake,
    now,
  });
}

export function options(fake: typeof fetch, now = () => 0): Options {
  return {
    api: API,
    environment: "development",
    domain: "example",
    token: tokens(fake, now),
    fetch: fake,
  };
}

export const TOKEN_ISSUED = () => json(200, { value: JOB_TOKEN });
