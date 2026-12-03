// The caller, read from the token the Frontdoor signs and sends as `x-flex-secure`. It is read and
// never verified: API Gateway admits only the requests the Frontdoor signed, and a gateway verifies
// the token on every call the domain makes with it. So this reading is not an authentication
// control, and the token is passed on unchanged.

import { isCanonicalBase64url } from "@repo/cloudfront-js-utils/is-canonical-base64url";
import { jwtSegmentObject } from "@repo/cloudfront-js-utils/jwt-segment-object";

import type { PairwiseId, PushId } from "../caller.ts";
import type { Caller } from "../handler.ts";

export interface CallerToken {
  readonly caller: Caller;
  readonly token: string;
  /**
   * The gateways whose mocks a test user chose, which the gateway client invokes in their place.
   * Empty for every other caller. Never a handler's: it is the client's choice, not the domain's.
   */
  readonly mockGateways: readonly string[];
}

function isPairwiseId(value: unknown): value is PairwiseId {
  return typeof value === "string" && value !== "";
}

function isPushId(value: unknown): value is PushId {
  return typeof value === "string" && value !== "";
}

/** The caller and their token, or undefined when the token is missing or unreadable. */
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

  const { pairwiseId, pushId, mockGateways } = jwtSegmentObject(payload) ?? {};

  if (!isPairwiseId(pairwiseId) || !isPushId(pushId)) return undefined;

  // Absent for every caller but a test user who chose mocks. A mock refuses a caller who didn't
  // choose it, so a domain that read this wrongly would only see its calls refused.
  if (mockGateways !== undefined && !isGatewayIds(mockGateways)) {
    return undefined;
  }

  return {
    caller: { pairwiseId, pushId },
    token,
    mockGateways: mockGateways ?? [],
  };
}

function isGatewayIds(value: unknown): value is readonly string[] {
  return (
    Array.isArray(value) &&
    value.every((id) => typeof id === "string" && id !== "")
  );
}
