import type { TrustedIssuer } from "@repo/frontdoor-shared";

// Baked into the function when it is built, once per environment.
export interface ViewerRequestConfig {
  readonly issuers: readonly TrustedIssuer[];
  /**
   * Whether the environment has mock gateways, which a test user may choose with
   * `x-flex-mock-gateways`. Where it hasn't, a request that names any is refused.
   */
  readonly mockGateways: boolean;
}
