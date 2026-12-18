// What the harness's own tests share: a domain of two gateways, each a client package's factory
// carrying a mock that answers with what the caller token it was sent says, and the environment the
// platform's test action gives a domain's tests. Nothing here creates a test client, so the file a
// test creates one in is the test's own.

import type { GatewayClient } from "@govuk-once/flex-gateway-client";
import { createMockGatewayClient } from "@govuk-once/flex-gateway-client/mock";
import { jwtSegmentObject } from "@repo/cloudfront-js-utils/jwt-segment-object";
import { vi } from "vitest";
import { z } from "zod";

import type { DomainConfig } from "../../src/types.ts";

// The shape a generated contract's `Operations` has, for a gateway of one operation.
export interface Operations {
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
            readonly mockAnswers?: unknown;
          };
        };
  };
}

// The token's claims, as a gateway would read them.
const claimsOf = (token: string | undefined) =>
  jwtSegmentObject(token?.split(".")[1] ?? "") ?? {};

// A gateway's client, as a client package exports it, carrying a `mock` that loads the gateway's
// mock. The mock answers with what the caller token it was sent says.
export function gateway<const GatewayId extends string>(gatewayId: GatewayId) {
  const createMock = Object.assign(
    () =>
      createMockGatewayClient<Operations>(gatewayId, ["whoAmI"], (event) => {
        const { pairwiseId, mockGateways, mockAnswers } = claimsOf(
          (event as { secure?: { token?: string } }).secure?.token,
        );
        return Promise.resolve({
          ok: true,
          outcome: "ok",
          data: { pairwiseId, mockGateways, mockAnswers },
        });
      }),
    {
      gatewayId,
      answers: {
        whoAmI: ["NOT_FOUND", "UPSTREAM_ERROR", "mock-nobody"],
        whoIs: ["NOT_FOUND"],
      },
    } as const,
  );
  const mock = vi.fn(() => Promise.resolve(createMock));
  const create = Object.assign(
    (): GatewayClient<Operations> => {
      throw new Error("a test must never make the gateway's own client");
    },
    { gatewayId, mock },
  );
  return { create, mock };
}

export const STORE = gateway("store");
export const AUDIT = gateway("audit");

export const ANSWER = z.object({
  pairwiseId: z.unknown(),
  mockGateways: z.unknown(),
  mockAnswers: z.unknown().optional(),
});

// A domain whose one route answers with what the store's mock was told about the caller.
export const domain: DomainConfig<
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

// The environment the platform's test action gives the tests, and the services the client asks,
// each answering with what the test gives it. Returns what was sent.
export function deployed() {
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

  // What the last request to the Frontdoor chose of the gateways' mocks.
  return () => {
    const [url, init] = fetch.mock.lastCall ?? [];
    return {
      url: url?.href,
      mockGateways: new Headers(init?.headers).get("x-flex-mock-gateways"),
    };
  };
}
