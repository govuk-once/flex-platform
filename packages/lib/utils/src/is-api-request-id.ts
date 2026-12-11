const API_REQUEST_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Whether a value has the form of a REST API's request ID, a UUID, as API Gateway writes it. A
 * value of this form holds no text of a caller's, so it can be logged as it is.
 */
export function isApiRequestId(value: unknown): value is string {
  return typeof value === "string" && API_REQUEST_ID.test(value);
}
