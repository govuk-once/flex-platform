import { jwtSegmentObject } from "@repo/cloudfront-js-utils/jwt-segment-object";
import { readUnverifiedCaller } from "@repo/gateway-runtime/caller-token-checks";
import { describe, expect, it } from "vitest";

import { testCallerToken } from "./caller-token.ts";

const NOW = Date.parse("2026-12-11T12:00:00Z");

// The checks a gateway's in-process mock holds a token to: every one the gateway makes but those
// that need the edge's key. A token that fails them is refused by every mock a test calls.
const read = (token: string) => readUnverifiedCaller(token, () => NOW);

describe("testCallerToken", () => {
  it("passes the checks a gateway's mock makes, as the caller it names", () => {
    const token = testCallerToken(
      { name: "bob", domain: "example", mockGateways: ["store", "audit"] },
      NOW,
    );

    expect(read(token)).toEqual({
      claims: { pairwiseId: "bob", service: "app", pushId: "bob-push-id" },
      tokenId: expect.any(String) as unknown,
      domain: "example",
      mockGateways: ["store", "audit"],
      mockAnswers: {},
    });
  });

  // The edge signs the claim only with a gateway in it, and a gateway refuses an empty one.
  it("leaves out the mocks a caller chose when there are none", () => {
    const token = testCallerToken(
      { name: "bob", domain: "example", mockGateways: [] },
      NOW,
    );

    expect(read(token).mockGateways).toEqual([]);
    expect(jwtSegmentObject(token.split(".")[1] ?? "")).not.toHaveProperty(
      "mockGateways",
    );
  });
});
