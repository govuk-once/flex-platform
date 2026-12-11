import type { GatewayClient } from "@govuk-once/flex-gateway-client";
import { createMockGatewayClient } from "@govuk-once/flex-gateway-client/mock";
import { jwtSegmentObject } from "@repo/cloudfront-js-utils/jwt-segment-object";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import type { DomainConfig } from "../types.ts";
import { createTestClient } from "./index.ts";

// The shape a generated contract's `Operations` has, for a gateway of one operation.
interface Operations {
  readonly whoAmI: {
    readonly input: Record<string, never>;
    readonly response:
      | { readonly ok: false; readonly error: { readonly code: string } }
      | {
          readonly ok: true;
          readonly outcome: "ok";
          readonly data: {
            readonly pairwiseId: unknown;
            readonly mockGateways: unknown;
          };
        };
  };
}

// The token's claims, as a gateway would read them.
const claimsOf = (token: string | undefined) =>
  jwtSegmentObject(token?.split(".")[1] ?? "") ?? {};

// A gateway's client and its mock, as a client package exports them. The mock answers with what the
// caller token it was sent says.
function gateway<const GatewayId extends string>(gatewayId: GatewayId) {
  const create = Object.assign(
    (): GatewayClient<Operations> => {
      throw new Error("a test must never make the gateway's own client");
    },
    { gatewayId },
  );
  const createMock = Object.assign(
    () =>
      createMockGatewayClient<Operations>(gatewayId, ["whoAmI"], (event) => {
        const { pairwiseId, mockGateways } = claimsOf(
          (event as { secure?: { token?: string } }).secure?.token,
        );
        return Promise.resolve({
          ok: true,
          outcome: "ok",
          data: { pairwiseId, mockGateways },
        });
      }),
    { gatewayId },
  );
  return { create, createMock };
}

const STORE = gateway("store");
const AUDIT = gateway("audit");

const ANSWER = z.object({
  pairwiseId: z.unknown(),
  mockGateways: z.unknown(),
});

// A domain whose one route answers with what the store's mock was told about the caller.
const domain: DomainConfig<
  DomainConfig["routes"],
  { store: typeof STORE.create; audit: typeof AUDIT.create }
> = {
  name: "domain-a",
  gateways: { store: STORE.create, audit: AUDIT.create },
  routes: {
    "GET /v1/me": {
      handler: async ({
        gateways,
      }: {
        gateways: { store: GatewayClient<Operations> };
      }) => {
        const response = await gateways.store.whoAmI();
        return response.ok
          ? { status: 200, body: response.data }
          : { status: 502 };
      },
      responses: { 200: ANSWER },
    },
  },
};

const mocks = { store: STORE.createMock, audit: AUDIT.createMock };

describe("createTestClient", () => {
  // The domain's lines go where the function's do, and a test's output is not this test's subject.
  beforeEach(() => {
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("sends each request as the default caller, choosing every gateway's mock", async () => {
    const client = await createTestClient(domain, { gateways: mocks });

    const response = await client.get("/v1/me");

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      pairwiseId: "default",
      mockGateways: ["store", "audit"],
    });
  });

  it("sends as another caller it was given, by name", async () => {
    const client = await createTestClient(domain, {
      gateways: mocks,
      callers: ["bob"],
    });

    const response = await client.as("bob").get("/v1/me");

    expect(await response.json()).toMatchObject({ pairwiseId: "bob" });
    expect(
      await (await client.as("default").get("/v1/me")).json(),
    ).toMatchObject({ pairwiseId: "default" });
  });

  it("refuses a caller it wasn't given, and a list that names one twice or the default", async () => {
    const client = await createTestClient(domain, { gateways: mocks });

    expect(() => client.as("bob")).toThrow(/no caller "bob"/);
    await expect(
      createTestClient(domain, { gateways: mocks, callers: ["bob", "bob"] }),
    ).rejects.toThrow(/"bob"/);
    await expect(
      createTestClient(domain, { gateways: mocks, callers: ["default"] }),
    ).rejects.toThrow(/"default"/);
  });

  it("refuses mocks that aren't the domain's gateways, under the names it gives them", async () => {
    const refused = (gateways: object) =>
      expect(createTestClient(domain, { gateways } as never)).rejects;

    await refused({ store: STORE.createMock }).toThrow(
      'gateways["audit"]: no mock given',
    );
    await refused({ store: AUDIT.createMock, audit: AUDIT.createMock }).toThrow(
      'gateways["store"]: a mock of "audit", not "store"',
    );
    await refused({ ...mocks, other: STORE.createMock }).toThrow(
      'gateways["other"]: the domain declares no gateway of this name',
    );
  });

  it("needs no options for a domain that calls no gateway, and chooses no mock", async () => {
    const handler = vi.fn(() => ({ status: 204 }));
    const client = await createTestClient({
      name: "domain-b",
      routes: { "GET /v1/ping": { handler, responses: { 204: null } } },
    });

    expect((await client.get("/v1/ping")).status).toBe(204);
  });

  it("sends to the deployed domain through the Frontdoor with FLEX_TEST_PIPELINE_API set", async () => {
    vi.stubEnv(
      "FLEX_TEST_PIPELINE_API",
      "https://sandbox.flex-shared.example/ci",
    );
    vi.stubEnv(
      "ACTIONS_ID_TOKEN_REQUEST_URL",
      "https://token.actions.example/token",
    );
    vi.stubEnv("ACTIONS_ID_TOKEN_REQUEST_TOKEN", "SYNTHETIC_REQUEST_TOKEN");
    const claims = Buffer.from('{"environment":"development"}').toString(
      "base64url",
    );
    const fetch = vi.fn((url: URL, _init: RequestInit) => {
      if (url.hostname === "token.actions.example") {
        return Promise.resolve(
          Response.json({ value: `e30.${claims}.SYNTHETIC_SIGNATURE` }),
        );
      }
      if (url.hostname === "sandbox.flex-shared.example") {
        return Promise.resolve(
          Response.json(
            {
              frontdoor: "https://app.example.test",
              tokens: ["SYNTHETIC_TOKEN"],
            },
            { status: 201 },
          ),
        );
      }
      return Promise.resolve(new Response(null, { status: 204 }));
    });
    vi.stubGlobal("fetch", fetch);

    const client = await createTestClient(domain, { gateways: mocks });
    const response = await client.get("/v1/me");

    const [url, init] = fetch.mock.lastCall ?? [];
    expect(response.status).toBe(204);
    expect(url?.href).toBe("https://app.example.test/app/domain-a/v1/me");
    expect(new Headers(init?.headers).get("x-flex-mock-gateways")).toBe(
      "store,audit",
    );
  });

  it("has at most five callers, the default included", async () => {
    await expect(
      createTestClient(domain, {
        gateways: mocks,
        callers: ["b", "c", "d", "e"],
      }),
    ).resolves.toBeDefined();
    await expect(
      createTestClient(domain, {
        gateways: mocks,
        callers: ["b", "c", "d", "e", "f"],
      }),
    ).rejects.toThrow("at most 5 callers");
  });

  it("is typed so every gateway the domain declares has a mock of that gateway", async () => {
    // @ts-expect-error a domain that calls gateways needs their mocks
    await expect(createTestClient(domain)).rejects.toThrow("no mock given");
    await expect(
      createTestClient(domain, {
        // @ts-expect-error each mock is of the gateway the domain names
        gateways: { ...mocks, store: AUDIT.createMock },
      }),
    ).rejects.toThrow("a mock of");
  });
});
