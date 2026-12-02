import { GatewayError, type VerifiedCaller } from "@repo/gateway-runtime";
import { assert, describe, expect, it } from "vitest";

import { chosenMockVerifier } from "./chosen.ts";

const caller = (mockGateways: readonly string[]): VerifiedCaller => ({
  claims: {
    pairwiseId: "mock-pairwise-id",
    service: "app",
    pushId: "mock-push-id",
  },
  tokenId: "request-1",
  mockGateways,
});

const verifying = (verified: VerifiedCaller) =>
  chosenMockVerifier(() => Promise.resolve(verified), "udp");

async function refusal(promise: Promise<unknown>): Promise<GatewayError> {
  try {
    await promise;
  } catch (error) {
    assert.instanceOf(error, GatewayError);
    return error;
  }
  throw new Error("expected the caller to be refused");
}

describe("chosenMockVerifier", () => {
  it("answers a caller who chose the gateway's mock", async () => {
    const verified = caller(["dvla", "udp"]);
    await expect(verifying(verified)("token")).resolves.toBe(verified);
  });

  it("refuses a caller who chose no mock as UNAUTHENTICATED", async () => {
    const error = await refusal(verifying(caller([]))("token"));
    expect(error.code).toBe("UNAUTHENTICATED");
  });

  it("refuses a caller who chose only other gateways' mocks", async () => {
    const error = await refusal(verifying(caller(["dvla", "udp-x"]))("token"));
    expect(error.code).toBe("UNAUTHENTICATED");
  });

  it("passes on a token the gateway's own check refuses", async () => {
    const refused = new GatewayError("SECURE_SIGNATURE_INVALID", "refused");
    const verify = chosenMockVerifier(() => Promise.reject(refused), "udp");
    await expect(verify("token")).rejects.toBe(refused);
  });
});
