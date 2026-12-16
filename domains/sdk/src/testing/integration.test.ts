import { createHash } from "node:crypto";

import { assert, describe, expect, it, vi } from "vitest";

import {
  type FetchUrl,
  frontdoorFetch,
  type IntegrationSettings,
  integrationSettings,
} from "./integration.ts";
import { verbs } from "./send.ts";

const PIPELINE_API = "https://sandbox.flex-shared.example/ci";

const ENV = {
  FLEX_TEST_PIPELINE_API: PIPELINE_API,
  ACTIONS_ID_TOKEN_REQUEST_URL:
    "https://token.actions.example/token?api-version=2.0",
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: "SYNTHETIC_REQUEST_TOKEN",
};

const FRONTDOOR = "https://app.sandbox.flex.example";

// A job's token, as GitHub issues one, read only for its claims.
const jobToken = (claims: object = { environment: "development" }) =>
  [
    "eyJhbGciOiJSUzI1NiJ9",
    Buffer.from(JSON.stringify(claims)).toString("base64url"),
    "SYNTHETIC_SIGNATURE",
  ].join(".");

function settings(env: Record<string, string> = ENV): IntegrationSettings {
  const found = integrationSettings(env);
  assert.isDefined(found);
  return found;
}

// What a request carried, as text: the harness sends a string or an ArrayBuffer.
function bodyText({ body }: RequestInit): string | undefined {
  if (typeof body === "string") return body;
  return body instanceof ArrayBuffer
    ? new TextDecoder().decode(body)
    : undefined;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

// GitHub issues the job's token, the pipeline API makes the test users it is asked for, and the
// Frontdoor answers 204 to the rest.
function fakeFetch(
  answers: {
    token?: () => Response;
    testUsers?: (count: number) => Response;
  } = {},
) {
  return vi.fn<FetchUrl>((url, init) => {
    if (url.origin === "https://token.actions.example") {
      return Promise.resolve(answers.token?.() ?? json({ value: jobToken() }));
    }
    if (url.href.startsWith(PIPELINE_API)) {
      const { count } = JSON.parse(bodyText(init) ?? "") as { count: number };
      return Promise.resolve(
        answers.testUsers?.(count) ??
          json(
            {
              frontdoor: FRONTDOOR,
              tokens: Array.from(
                { length: count },
                (_, at) => `SYNTHETIC_TOKEN_${String(at)}`,
              ),
            },
            201,
          ),
      );
    }
    return Promise.resolve(new Response(null, { status: 204 }));
  });
}

const CALLERS = new Set(["default", "bob", "carol"]);

describe("integrationSettings", () => {
  it("is off without FLEX_TEST_PIPELINE_API, or with it empty", () => {
    expect(integrationSettings({})).toBeUndefined();
    expect(
      integrationSettings({ ...ENV, FLEX_TEST_PIPELINE_API: "" }),
    ).toBeUndefined();
  });

  it.each([
    "http://sandbox.flex-shared.example/ci",
    "https://sandbox.flex-shared.example",
    "https://sandbox.flex-shared.example/ci?x=1",
  ])("refuses %s as the pipeline API's address", (address) => {
    expect(() =>
      integrationSettings({ ...ENV, FLEX_TEST_PIPELINE_API: address }),
    ).toThrow("must be the pipeline API's address");
  });

  it("needs a job that may ask GitHub for its token", () => {
    expect(() =>
      integrationSettings({ FLEX_TEST_PIPELINE_API: PIPELINE_API }),
    ).toThrow("with the permission id-token: write");
  });
});

describe("frontdoorFetch", () => {
  it("asks GitHub for the job's token, made out to the pipeline API", async () => {
    const fetch = fakeFetch();

    await frontdoorFetch(settings(), "domain-a", CALLERS, [], fetch);

    const [[url, init] = []] = fetch.mock.calls;
    expect(url?.href).toBe(
      "https://token.actions.example/token?api-version=2.0&audience=https%3A%2F%2Fsandbox.flex-shared.example%2Fci",
    );
    expect(init?.headers).toEqual({
      authorization: "Bearer SYNTHETIC_REQUEST_TOKEN",
    });
    expect(init?.redirect).toBe("error");
  });

  it("asks the pipeline API, as the job, for a test user for each caller, in the job's environment", async () => {
    const fetch = fakeFetch();

    await frontdoorFetch(settings(), "domain-a", CALLERS, [], fetch);

    const [, [url, init] = []] = fetch.mock.calls;
    const body = '{"count":3}';
    expect(url?.href).toBe(
      `${PIPELINE_API}/environments/development/domains/domain-a/test-users`,
    );
    expect(init).toMatchObject({
      method: "POST",
      body,
      redirect: "error",
      headers: {
        "x-flex-ci-token": jobToken(),
        "content-type": "application/json",
        "x-amz-content-sha256": createHash("sha256").update(body).digest("hex"),
      },
    });
  });

  it("sends each caller's requests as their own test user, to the domain at the Frontdoor, choosing the mocks", async () => {
    const fetch = fakeFetch();
    const fetchAs = await frontdoorFetch(
      settings(),
      "domain-a",
      CALLERS,
      ["store", "audit"],
      fetch,
    );

    await verbs(fetchAs("bob", {})).put("/v1/items/1?full=true", { a: 1 });
    await verbs(fetchAs("carol", { store: { getItem: "NOT_FOUND" } })).get(
      "/v1/me",
    );

    const [, , [url, init] = [], [, carols] = []] = fetch.mock.calls;
    assert.isDefined(init);
    const headers = new Headers(init.headers);
    expect(url?.href).toBe(`${FRONTDOOR}/app/domain-a/v1/items/1?full=true`);
    expect(init.method).toBe("PUT");
    expect(init.redirect).toBe("manual");
    expect(headers.get("authorization")).toBe("Bearer SYNTHETIC_TOKEN_1");
    expect(headers.get("x-flex-mock-gateways")).toBe("store,audit");
    expect(headers.get("content-type")).toBe("application/json");
    expect(bodyText(init)).toBe('{"a":1}');
    const carolsHeaders = new Headers(carols?.headers);
    expect(carolsHeaders.get("authorization")).toBe("Bearer SYNTHETIC_TOKEN_2");
    expect(carolsHeaders.get("x-flex-mock-gateways")).toBe(
      "store;getItem=NOT_FOUND,audit",
    );
  });

  it("chooses no mocks when there are none, and answers with the Frontdoor's response", async () => {
    const fetch = fakeFetch();
    const fetchAs = await frontdoorFetch(
      settings(),
      "domain-a",
      new Set(["default"]),
      [],
      fetch,
    );
    fetch.mockResolvedValueOnce(json({ code: "refused" }, 403));

    const response = await verbs(fetchAs("default", {})).get("/v1/me");

    const [, init] = fetch.mock.lastCall ?? [];
    expect(new Headers(init?.headers).has("x-flex-mock-gateways")).toBe(false);
    expect(init?.body).toBeUndefined();
    expect(response.status).toBe(403);
  });

  it("can't be sent elsewhere by the test's path", async () => {
    const fetch = fakeFetch();
    const fetchAs = await frontdoorFetch(
      settings(),
      "domain-a",
      new Set(["default"]),
      [],
      fetch,
    );

    await verbs(fetchAs("default", {})).get("//elsewhere.test/v1/me");

    expect(fetch.mock.lastCall?.[0].origin).toBe(FRONTDOOR);
  });

  it("says why the pipeline API made no test users, and where to find its logs", async () => {
    const fetch = fakeFetch({
      testUsers: () =>
        new Response(
          JSON.stringify({ message: "This environment has no test users" }),
          { status: 409, headers: { "x-correlation-id": "1-abc-def" } },
        ),
    });

    await expect(
      frontdoorFetch(settings(), "domain-a", CALLERS, [], fetch),
    ).rejects.toThrow(
      "The pipeline API made no test users: 409 This environment has no test users (request 1-abc-def)",
    );
  });

  it.each([
    { frontdoor: FRONTDOOR, tokens: ["SYNTHETIC_TOKEN_0"] },
    { frontdoor: "http://app.sandbox.flex.example", tokens: ["a", "b", "c"] },
    { frontdoor: `${FRONTDOOR}/app`, tokens: ["a", "b", "c"] },
    { frontdoor: FRONTDOOR, tokens: ["a", "", "c"] },
  ])("refuses the answer %j for three callers", async (answer) => {
    const fetch = fakeFetch({ testUsers: () => json(answer, 201) });

    await expect(
      frontdoorFetch(settings(), "domain-a", CALLERS, [], fetch),
    ).rejects.toThrow("held no test users");
  });

  it("needs a job in a GitHub environment", async () => {
    const fetch = fakeFetch({
      token: () => json({ value: jobToken({ repository: "a/b" }) }),
    });

    await expect(
      frontdoorFetch(settings(), "domain-a", CALLERS, [], fetch),
    ).rejects.toThrow("The job runs in no GitHub environment");
  });

  it.each([
    ["a name over 32 characters", "a".repeat(33)],
    ["a name ending in a hyphen", "development-"],
  ])(
    "refuses a GitHub environment that isn't a platform name: %s",
    async (_, environment) => {
      const fetch = fakeFetch({
        token: () => json({ value: jobToken({ environment }) }),
      });

      await expect(
        frontdoorFetch(settings(), "domain-a", CALLERS, [], fetch),
      ).rejects.toThrow("The job runs in no GitHub environment");
    },
  );

  it("says when GitHub issues no token", async () => {
    const fetch = fakeFetch({ token: () => json({}, 403) });

    await expect(
      frontdoorFetch(settings(), "domain-a", CALLERS, [], fetch),
    ).rejects.toThrow("GitHub issued no token for the job: 403");
  });
});
