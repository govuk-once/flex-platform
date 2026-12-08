// The caller, read from the token the Frontdoor signs and sends as `x-flex-secure`. It is read and
// never verified: API Gateway admits only the requests the Frontdoor signed, and a gateway verifies
// the token on every call the domain makes with it. So this reading is not an authentication
// control, and the token is passed on unchanged.

import { isCanonicalBase64url } from "@repo/cloudfront-js-utils/is-canonical-base64url";
import { jwtSegmentObject } from "@repo/cloudfront-js-utils/jwt-segment-object";
import { isFrontdoorRequestId } from "@repo/utils/is-frontdoor-request-id";

// What the SDK keeps from the token: the token itself, to pass on to gateways, and each value a
// log line must not hold. A handler is given none of it, since a gateway sets the caller's IDs
// itself.
export interface CallerToken {
  readonly token: string;
  readonly pairwiseId: string;
  readonly pushId: string;
  readonly frontdoorRequestId?: string;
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

  const { pairwiseId, pushId, jti } = jwtSegmentObject(payload) ?? {};

  if (!isId(pairwiseId) || !isId(pushId)) return undefined;

  return {
    token,
    pairwiseId,
    pushId,
    ...(isFrontdoorRequestId(jti) ? { frontdoorRequestId: jti } : {}),
  };
}
