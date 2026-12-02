import {
  SECURE_CLAIMS,
  type SecureClaim,
  type SecureClaims,
} from "@repo/gateway-core";
import { GatewayError } from "@repo/gateway-runtime";
import { isRecord } from "@repo/utils/is-record";

// A fixture's data can answer with what the caller token says, so a mock called by a test user
// echoes that user's own identifiers, as the upstream would, and not a stranger's. Any object
// holding the key below is such a reference, and holds nothing else: `{ "$caller": "pushId" }`.

/** The key of a reference to one of the caller token's claims, in a fixture's data. */
export const CALLER_REFERENCE = "$caller";

const CLAIMS: ReadonlySet<string> = new Set(SECURE_CLAIMS);

/** Whether a value names a claim the caller token carries. */
export const isSecureClaim = (value: unknown): value is SecureClaim =>
  typeof value === "string" && CLAIMS.has(value);

/**
 * A fixture's data as it answers this caller: a copy, with each reference replaced by the claim
 * it names. A copy, too, so nothing a caller does to one answer changes the next. Own fields
 * only: the data came from `JSON.parse`.
 */
export function answerAs(data: unknown, claims: SecureClaims): unknown {
  if (Array.isArray(data)) {
    return data.map((item: unknown) => answerAs(item, claims));
  }
  if (!isRecord(data)) return data;
  if (Object.hasOwn(data, CALLER_REFERENCE)) {
    const claim = data[CALLER_REFERENCE];
    if (Object.keys(data).length !== 1 || !isSecureClaim(claim)) {
      // Codegen refuses such a fixture, so this is a mock built some other way.
      throw new GatewayError(
        "INTERNAL",
        "The fixture holds a reference to the caller that names no claim",
      );
    }
    return claims[claim];
  }
  return Object.fromEntries(
    Object.entries(data).map(([key, value]) => [key, answerAs(value, claims)]),
  );
}
