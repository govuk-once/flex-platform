// The caller, read from the token the Frontdoor signs and sends as `x-flex-secure`. It is read and
// never verified: API Gateway admits only the requests the Frontdoor signed, and a gateway verifies
// the token on every call the domain makes with it. So this reading is not an authentication
// control, and the token is passed on unchanged.

import { isCanonicalBase64url } from "@repo/cloudfront-js-utils/is-canonical-base64url";
import { jwtSegmentObject } from "@repo/cloudfront-js-utils/jwt-segment-object";
import type { CallerTokenClaim } from "@repo/platform-contract/caller-token";
import { isFrontdoorRequestId } from "@repo/utils/is-frontdoor-request-id";

// What the SDK keeps from the token: the token itself, to pass on to gateways, each value a log
// line must not hold, and the mocks a test user chose, for the gateway client. A handler is given
// none of it, since a gateway sets the caller's IDs itself.
export interface CallerToken {
  readonly token: string;
  readonly pairwiseId: string;
  readonly pushId: string;
  readonly frontdoorRequestId?: string;
  /**
   * The gateways whose mocks a test user chose, which the gateway client invokes in their place.
   * Empty for every other caller. Never a handler's: it is the client's choice, not the domain's.
   */
  readonly mockGateways: readonly string[];
}

function isId(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

/** The token and the caller's IDs, or undefined when the token is missing or unreadable. */
export function readCallerToken(
  token: string | null | undefined,
): CallerToken | undefined {
  const segments = token?.split(".") ?? [];

  // Every segment, since the payload's alone would read a token with text after its signature.
  if (
    token == null ||
    segments.length !== 3 ||
    !segments.every(isCanonicalBase64url)
  ) {
    return undefined;
  }

  const [, payload] = segments;

  // Each claim by the name the edge signs it under: one the contract doesn't hold fails to compile.
  const claims: Partial<Record<CallerTokenClaim, unknown>> =
    jwtSegmentObject(payload) ?? {};
  const { pairwiseId, pushId, jti, mockGateways } = claims;

  if (!isId(pairwiseId) || !isId(pushId)) return undefined;

  // Absent for every caller but a test user who chose mocks, and then at least one id, as the edge
  // signs it and the gateway reads it. A mock refuses a caller who didn't choose it, so a domain
  // that read this wrongly would only see its calls refused.
  if (mockGateways !== undefined && !isGatewayIds(mockGateways)) {
    return undefined;
  }

  return {
    token,
    pairwiseId,
    pushId,
    ...(isFrontdoorRequestId(jti) ? { frontdoorRequestId: jti } : {}),
    mockGateways: mockGateways ?? [],
  };
}

function isGatewayIds(value: unknown): value is readonly string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((id) => typeof id === "string" && id !== "")
  );
}
