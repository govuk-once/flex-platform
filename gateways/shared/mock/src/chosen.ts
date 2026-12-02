import { GatewayError, type VerifyCallerToken } from "@repo/gateway-runtime";

// A mock answers only a test user who chose it. The edge signs that choice into the caller token
// for a test user alone, so a real user's call that reached a mock, by a domain's mistake or by
// any other route, is refused rather than answered from fixtures.

/** `verify`, refusing a caller whose token doesn't choose the mock of the gateway `gatewayId`. */
export function chosenMockVerifier(
  verify: VerifyCallerToken,
  gatewayId: string,
): VerifyCallerToken {
  return async (token, log) => {
    const caller = await verify(token, log);
    if (!caller.mockGateways.includes(gatewayId)) {
      throw new GatewayError(
        "UNAUTHENTICATED",
        "The caller token doesn't choose this gateway's mock",
      );
    }
    return caller;
  };
}
