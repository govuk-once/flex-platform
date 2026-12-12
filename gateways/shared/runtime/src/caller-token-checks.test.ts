import type { SecureClaims } from "@repo/gateway-core";
import type { CallerTokenPayload } from "@repo/platform-contract/caller-token";
import { assert, describe, expect, expectTypeOf, it } from "vitest";

import { readUnverifiedCaller } from "./caller-token-checks.ts";
import { GatewayError } from "./errors.ts";

const NOW = Date.parse("2026-12-09T12:00:00Z");
const IAT = NOW / 1000;

const b64 = (value: unknown) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");

function token(
  payload: Record<string, unknown> = {},
  signature = Buffer.alloc(64).toString("base64url"),
): string {
  return [
    b64({ alg: "EdDSA", typ: "JWT", kid: "20261209T110000Z" }),
    b64({
      pairwiseId: "user-a",
      service: "app",
      pushId: "push-a",
      aud: "flex:sandbox:gateways",
      iat: IAT,
      exp: IAT + 60,
      jti: "request-1",
      domain: "domain-a",
      ...payload,
    }),
    signature,
  ].join(".");
}

const read = (value: string | undefined) =>
  readUnverifiedCaller(value, () => NOW);

function refusal(value: string | undefined): GatewayError {
  try {
    read(value);
  } catch (error) {
    assert.instanceOf(error, GatewayError);
    return error;
  }
  throw new Error("The token was read");
}

describe("readUnverifiedCaller", () => {
  it("gives a token's caller, as the verifier would", () => {
    expect(read(token({ mockGateways: ["udp"] }))).toEqual({
      claims: { pairwiseId: "user-a", service: "app", pushId: "push-a" },
      tokenId: "request-1",
      domain: "domain-a",
      mockGateways: ["udp"],
    });
  });

  // What needs the edge's key: there is none in a domain's unit tests.
  it("checks neither the signature, the key nor the audience", () => {
    const signature = Buffer.alloc(64, 7).toString("base64url");

    expect(
      read(token({ aud: "flex:elsewhere:gateways" }, signature)).tokenId,
    ).toBe("request-1");
  });

  it("holds the token to the rest of the verifier's checks", () => {
    expect(refusal(undefined).code).toBe("UNAUTHENTICATED");
    expect(refusal(token({ exp: IAT - 10, iat: IAT - 70 })).message).toBe(
      "Caller token refused: expired",
    );
    expect(refusal(token({ pushId: undefined })).message).toBe(
      "Caller token refused: claim pushId",
    );
    expect(refusal(token({ domain: undefined })).message).toBe(
      "Caller token refused: claim domain",
    );
    expect(refusal(token({}, "c2lnbmF0dXJl")).message).toBe(
      "Caller token refused: signature",
    );
  });
});

describe("the secure claims", () => {
  // A secure binding compares an input with one of these, so each is a claim the edge signs, and
  // a string as it signs it.
  it("are each a string claim of the token's payload", () => {
    expectTypeOf<
      Pick<CallerTokenPayload, keyof SecureClaims>
    >().toEqualTypeOf<SecureClaims>();
  });
});
