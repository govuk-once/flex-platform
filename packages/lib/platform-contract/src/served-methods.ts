// The methods the platform serves: the ones the Frontdoor lets through, and so the ones a domain's
// route may take. CloudFront itself allows every method.
export const SERVED_METHODS = [
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
] as const;

export type ServedMethod = (typeof SERVED_METHODS)[number];

export function isServedMethod(method: string): method is ServedMethod {
  return (SERVED_METHODS as readonly string[]).includes(method);
}
