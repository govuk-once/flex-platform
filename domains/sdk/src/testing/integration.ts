// Integration mode: the harness sends a test's requests to the deployed domain through the
// Frontdoor, each caller a new test user, choosing the same mocks a unit test does. The platform's
// test action turns it on by setting `FLEX_TEST_PIPELINE_API`, in a GitHub Actions job that may
// ask GitHub for its token. The harness asks the pipeline API, as that job, for a test user for
// each caller, and the API answers with their tokens and the Frontdoor to send to. So a suite runs
// either way unchanged, and a domain's pipeline sets nothing else.

import { createHash } from "node:crypto";

import { isPlatformName } from "@repo/cloudfront-js-utils/is-platform-name";
import { jwtSegmentObject } from "@repo/cloudfront-js-utils/jwt-segment-object";
import {
  CI_TOKEN_HEADER,
  CORRELATION_ID_HEADER,
  MOCK_GATEWAYS_HEADER,
} from "@repo/platform-contract/headers";
import {
  type MockAnswers,
  mockGatewaysHeader,
} from "@repo/platform-contract/mock-answers";
import { heldValue } from "@repo/utils/held-value";
import { isRecord } from "@repo/utils/is-record";
import { printable } from "@repo/utils/printable";

import type { Fetch } from "./send.ts";

// The pipeline API's address, which is also the audience of the job's token. Setting it is what
// turns integration mode on.
const PIPELINE_API = "FLEX_TEST_PIPELINE_API";

// What GitHub gives a job with `id-token: write`, to ask for the job's token with.
const TOKEN_REQUEST_URL = "ACTIONS_ID_TOKEN_REQUEST_URL";
const TOKEN_REQUEST_TOKEN = "ACTIONS_ID_TOKEN_REQUEST_TOKEN";

// As the release action holds the address to it: https, a host, and a path.
const API_ADDRESS = /^https:\/\/[a-z0-9.-]+(?:\/[\w.~-]+)+$/;

const API_TIMEOUT_MS = 30_000;

/** Sends a test's requests as the caller of this name, with the answers the test chose. */
export type FetchAs = (caller: string, mockAnswers: MockAnswers) => Fetch;

/** `fetch`, as the harness calls it: always with an address and its options. */
export type FetchUrl = (url: URL, init: RequestInit) => Promise<Response>;

export interface IntegrationSettings {
  /** The pipeline API's address, such as `https://<the stage's shared zone>/ci`. */
  readonly pipelineApi: string;
  readonly tokenRequestUrl: URL;
  readonly tokenRequestToken: string;
}

type Env = Readonly<Record<string, string | undefined>>;

/** What integration mode needs, or `undefined` when `FLEX_TEST_PIPELINE_API` isn't set. */
export function integrationSettings(env: Env): IntegrationSettings | undefined {
  const pipelineApi = env[PIPELINE_API] ?? "";
  if (pipelineApi === "") return undefined;

  if (!API_ADDRESS.test(pipelineApi)) {
    throw new TypeError(
      `${PIPELINE_API} must be the pipeline API's address, such as https://production.flex-shared.once.service.gov.uk/ci`,
    );
  }
  const tokenRequestUrl = URL.parse(env[TOKEN_REQUEST_URL] ?? "");
  const tokenRequestToken = env[TOKEN_REQUEST_TOKEN] ?? "";
  if (tokenRequestUrl === null || tokenRequestToken === "") {
    throw new TypeError(
      `${PIPELINE_API} is set, so the test client calls the deployed domain, as a GitHub Actions job with the permission id-token: write`,
    );
  }

  return { pipelineApi, tokenRequestUrl, tokenRequestToken };
}

function stringField(value: unknown, name: string): string | undefined {
  const field = isRecord(value) ? value[name] : undefined;
  return typeof field === "string" ? field : undefined;
}

const answerOf = (response: Response): Promise<unknown> =>
  response.json().catch(() => undefined);

// What a refusal says: the status, the API's own message, and its ID for the request, which finds
// the platform's logs of it. Each is printable, since a proxy on the way may have written it.
async function refusal(what: string, response: Response): Promise<Error> {
  const message = stringField(await answerOf(response), "message");
  const trace = response.headers.get(CORRELATION_ID_HEADER);
  return new Error(
    printable(
      [
        `${what}: ${String(response.status)}`,
        message === undefined ? "" : ` ${message}`,
        trace === null ? "" : ` (request ${trace})`,
      ].join(""),
    ),
  );
}

// The job's token, made out to the pipeline API.
async function jobToken(
  settings: IntegrationSettings,
  fetch: FetchUrl,
): Promise<string> {
  const url = new URL(settings.tokenRequestUrl);
  url.searchParams.set("audience", settings.pipelineApi);

  const response = await fetch(url, {
    headers: { authorization: `Bearer ${settings.tokenRequestToken}` },
    redirect: "error",
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw await refusal("GitHub issued no token for the job", response);
  }
  const token = stringField(await answerOf(response), "value");
  if (token === undefined || token === "") {
    throw new Error("GitHub's answer held no token for the job");
  }
  return token;
}

// The GitHub environment the job runs in, which names the platform's environment to test in. It is
// read from the job's own token, so it is the one the pipeline API will see, which verifies it.
function jobEnvironment(token: string): string {
  const claims = jwtSegmentObject(token.split(".")[1]);
  const environment = stringField(claims, "environment");
  if (environment === undefined || !isPlatformName(environment)) {
    throw new Error(
      "The job runs in no GitHub environment named for the platform's. Give the job one, such as `environment: development`",
    );
  }
  return environment;
}

interface TestUsers {
  readonly frontdoor: URL;
  readonly tokens: readonly string[];
}

// New test users, one for each token, and the Frontdoor to send their requests to.
async function testUsers(
  settings: IntegrationSettings,
  domainName: string,
  count: number,
  fetch: FetchUrl,
): Promise<TestUsers> {
  const token = await jobToken(settings, fetch);
  const environment = jobEnvironment(token);
  const body = JSON.stringify({ count });

  const response = await fetch(
    new URL(
      `${settings.pipelineApi}/environments/${environment}/domains/${encodeURIComponent(domainName)}/test-users`,
    ),
    {
      method: "POST",
      headers: {
        [CI_TOKEN_HEADER]: token,
        "content-type": "application/json",
        // CloudFront can't hash a body, so it signs the hash it is given.
        "x-amz-content-sha256": createHash("sha256").update(body).digest("hex"),
      },
      body,
      // A redirect would carry the token to wherever it pointed.
      redirect: "error",
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    },
  );
  if (response.status !== 201) {
    throw await refusal("The pipeline API made no test users", response);
  }

  const answer = await answerOf(response);
  const frontdoor = URL.parse(stringField(answer, "frontdoor") ?? "");
  const tokens: unknown = isRecord(answer) ? answer["tokens"] : undefined;
  if (
    frontdoor?.protocol !== "https:" ||
    frontdoor.pathname !== "/" ||
    !Array.isArray(tokens) ||
    tokens.length !== count ||
    !tokens.every((value) => typeof value === "string" && value !== "")
  ) {
    throw new Error("The pipeline API's answer held no test users");
  }
  return { frontdoor, tokens: tokens as string[] };
}

/**
 * Asks for a new test user for each caller, then gives a `Fetch` for each that sends a test's
 * request to `/app/<domain>/<path>` at the Frontdoor, as them, choosing `mockGateways` and the
 * answers it is given.
 */
export async function frontdoorFetch(
  settings: IntegrationSettings,
  domainName: string,
  callers: ReadonlySet<string>,
  mockGateways: readonly string[],
  fetch: FetchUrl,
): Promise<FetchAs> {
  const names = [...callers];
  const { frontdoor, tokens } = await testUsers(
    settings,
    domainName,
    names.length,
    fetch,
  );
  // The API answers with a token for each user it was asked for, in no one's name, so each caller
  // takes the token in its place.
  const tokenOf = new Map(
    names.map((name, at) => [name, tokens[at] ?? ""] as const),
  );

  return (caller, mockAnswers) => async (request) => {
    const headers = new Headers(request.headers);
    headers.set("authorization", `Bearer ${heldValue(tokenOf, caller)}`);
    if (mockGateways.length > 0) {
      headers.set(
        MOCK_GATEWAYS_HEADER,
        mockGatewaysHeader(mockGateways, mockAnswers),
      );
    }

    // Only the path and query are the test's: written after "/app/<domain>", they can't name
    // another host, so the token goes to the Frontdoor alone. A redirect is the answer, not
    // somewhere to follow with the token.
    const { pathname, search } = new URL(request.url);

    return fetch(new URL(`/app/${domainName}${pathname}${search}`, frontdoor), {
      method: request.method,
      headers,
      ...(request.body === null ? {} : { body: await request.arrayBuffer() }),
      redirect: "manual",
    });
  };
}
