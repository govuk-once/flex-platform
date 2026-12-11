const FRONTDOOR_REQUEST_ID = /^[A-Za-z0-9_=-]{1,128}$/;

/**
 * Whether a value has the form of CloudFront's request ID, which the Frontdoor signs into the
 * caller token as `jti`. A value of this form holds no text of a caller's, so it can be logged as
 * it is.
 */
export function isFrontdoorRequestId(value: unknown): value is string {
  return typeof value === "string" && FRONTDOOR_REQUEST_ID.test(value);
}
