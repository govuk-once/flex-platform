import { assert, describe, expect, it } from "vitest";

import type { VerifiedCaller } from "./caller-token-checks.ts";
import { GatewayError } from "./errors.ts";
import { type GatewayKind, verifyingMockChoice } from "./mock-choice.ts";

const caller = (mockGateways: readonly string[]): VerifiedCaller => ({
  claims: {
    pairwiseId: "mock-pairwise-id",
    service: "app",
    pushId: "mock-push-id",
  },
  tokenId: "request-1",
  domain: "domain-a",
  mockGateways,
  mockAnswers: {},
});

const verifying = (kind: GatewayKind, verified: VerifiedCaller) =>
  verifyingMockChoice(() => Promise.resolve(verified), "udp", kind);

async function refusal(promise: Promise<unknown>): Promise<GatewayError> {
  try {
    await promise;
  } catch (error) {
    assert.instanceOf(error, GatewayError);
    return error;
  }
  throw new Error("expected the caller to be refused");
}

describe("verifyingMockChoice", () => {
  describe("for a mock", () => {
    it("answers a caller who chose it", async () => {
      const verified = caller(["dvla", "udp"]);
      await expect(verifying("mock", verified)("token")).resolves.toBe(
        verified,
      );
    });

    it("refuses a caller who chose no mock as UNAUTHENTICATED", async () => {
      const error = await refusal(verifying("mock", caller([]))("token"));
      expect(error.code).toBe("UNAUTHENTICATED");
    });

    it("refuses a caller who chose only other gateways' mocks", async () => {
      const error = await refusal(
        verifying("mock", caller(["dvla", "udp-x"]))("token"),
      );
      expect(error.code).toBe("UNAUTHENTICATED");
    });
  });

  describe("for a gateway", () => {
    it("answers a caller who chose no mock, or only other gateways' mocks", async () => {
      for (const verified of [caller([]), caller(["dvla", "udp-x"])]) {
        await expect(verifying("gateway", verified)("token")).resolves.toBe(
          verified,
        );
      }
    });

    it("refuses a caller who chose its mock as UNAUTHENTICATED", async () => {
      const error = await refusal(
        verifying("gateway", caller(["udp"]))("token"),
      );
      expect(error.code).toBe("UNAUTHENTICATED");
    });
  });

  it("passes on a token the verifier refuses", async () => {
    const refused = new GatewayError("SECURE_SIGNATURE_INVALID", "refused");
    const verify = verifyingMockChoice(
      () => Promise.reject(refused),
      "udp",
      "gateway",
    );
    await expect(verify("token")).rejects.toBe(refused);
  });
});
