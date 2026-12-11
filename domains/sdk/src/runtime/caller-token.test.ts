import { describe, expect, it } from "vitest";

import { readCallerToken } from "./caller-token.ts";

const segment = (value: unknown) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");

const tokenWith = (claims: unknown) =>
  [segment({ alg: "EdDSA" }), segment(claims), "c2lnbmF0dXJl"].join(".");

const CLAIMS = { pairwiseId: "user-a", pushId: "push-a" };

describe("readCallerToken", () => {
  it("reads the caller's pairwise ID and push ID, and keeps the token as it was sent", () => {
    const token = tokenWith({ ...CLAIMS, service: "app" });

    expect(readCallerToken(token)).toEqual({
      token,
      pairwiseId: "user-a",
      pushId: "push-a",
      mockGateways: [],
    });
  });

  it("reads the gateways whose mocks a test user chose", () => {
    const token = tokenWith({ ...CLAIMS, mockGateways: ["dvla", "udp"] });

    expect(readCallerToken(token)?.mockGateways).toEqual(["dvla", "udp"]);
  });

  it("reads the token's jti as the Frontdoor request ID", () => {
    expect(
      readCallerToken(
        tokenWith({ ...CLAIMS, jti: "Gx3kq8VbN2mZpQ7rT1sYwA==" }),
      ),
    ).toMatchObject({ frontdoorRequestId: "Gx3kq8VbN2mZpQ7rT1sYwA==" });
  });

  it.each([
    ["no jti", CLAIMS],
    ["a jti of another form", { ...CLAIMS, jti: "a b" }],
    ["a jti that is not text", { ...CLAIMS, jti: 7 }],
  ])(
    "reads the caller from a token with %s, and no Frontdoor request ID",
    (_case, claims) => {
      const read = readCallerToken(tokenWith(claims));

      expect(read).toMatchObject(CLAIMS);
      expect(read).not.toHaveProperty("frontdoorRequestId");
    },
  );

  it.each<[string, string | null | undefined]>([
    ["no token", undefined],
    ["a missing header", null],
    ["an empty token", ""],
    ["two segments", `${segment({})}.${segment(CLAIMS)}`],
    ["four segments", `${tokenWith(CLAIMS)}.extra`],
    ["another value after the signature", `${tokenWith(CLAIMS)}, evil`],
    ["an empty signature", `${segment({})}.${segment(CLAIMS)}.`],
    ["an empty header", `.${segment(CLAIMS)}.c2ln`],
    ["a header that is not base64url", `a+b=.${segment(CLAIMS)}.c2ln`],
    ["a payload that is not JSON", `${segment({})}.bm90IGpzb24.c2ln`],
    ["a payload that is not an object", tokenWith(["user-a"])],
    ["no pairwise ID", tokenWith({ pushId: "push-a" })],
    ["an empty pairwise ID", tokenWith({ ...CLAIMS, pairwiseId: "" })],
    [
      "a pairwise ID that is not a string",
      tokenWith({ ...CLAIMS, pairwiseId: 7 }),
    ],
    ["no push ID", tokenWith({ pairwiseId: "user-a" })],
    ["an empty push ID", tokenWith({ ...CLAIMS, pushId: "" })],
    [
      "mock gateways that aren't a list",
      tokenWith({ ...CLAIMS, mockGateways: "udp" }),
    ],
    [
      "an empty list of mock gateways",
      tokenWith({ ...CLAIMS, mockGateways: [] }),
    ],
    [
      "a mock gateway that isn't a string",
      tokenWith({ ...CLAIMS, mockGateways: ["udp", 7] }),
    ],
  ])("reads nothing from %s", (_case, token) => {
    expect(readCallerToken(token)).toBeUndefined();
  });
});
