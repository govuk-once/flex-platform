import type {
  VerifiedCaller,
  VerifyCallerToken,
} from "./caller-token-checks.ts";
import { GatewayError } from "./errors.ts";

// A test user chooses which gateways' mocks answer them, and the edge signs that choice into the
// caller token for a test user alone. Each side holds the caller to it: a mock answers only a
// caller who chose it, so a real user is never answered from fixtures, and a gateway answers no
// caller who chose its mock, so nobody is answered by an upstream they believe is mocked. A
// gateway client that predates the choice calls the gateway whatever the token says, and this is
// what tells the caller so.

/** Which of a gateway's two functions is answering: the gateway itself, or its mock. */
export type GatewayKind = "gateway" | "mock";

/** `verify`, then refusing a caller whose choice of mocks says another function should answer. */
export function verifyingMockChoice(
  verify: VerifyCallerToken,
  gatewayId: string,
  kind: GatewayKind,
): VerifyCallerToken {
  return async (token, log) => {
    const caller = await verify(token, log);
    checkMockChoice(caller, gatewayId, kind);
    return caller;
  };
}

function checkMockChoice(
  caller: VerifiedCaller,
  gatewayId: string,
  kind: GatewayKind,
): void {
  const chose = caller.mockGateways.includes(gatewayId);
  if (kind === "mock" && !chose) {
    throw new GatewayError(
      "UNAUTHENTICATED",
      "The caller token doesn't choose this gateway's mock",
    );
  }
  if (kind === "gateway" && chose) {
    throw new GatewayError(
      "UNAUTHENTICATED",
      "The caller token chooses this gateway's mock, not the gateway",
    );
  }
}
