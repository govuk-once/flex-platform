import type { TrustedIssuer } from "@repo/frontdoor-shared";

import type { EnvironmentConfig } from "../types.ts";

/**
 * The issuers an environment's edge lets through: its own, and its test user pool where it has
 * `testing`.
 */
export function trustedIssuers(
  environment: EnvironmentConfig,
): readonly TrustedIssuer[] {
  const { issuers } = environment.frontdoor;
  const { testing } = environment;
  return testing === null ? issuers : [...issuers, testing.userIssuer];
}
