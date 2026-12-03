/** What the JWKS invalidation function is built with, in one environment. */
export interface JwksInvalidationConfig {
  /**
   * The parameter that holds the ID of the distribution serving the key set, in the function's
   * own region. The distribution's stack writes it, so it isn't there until that stack deploys.
   */
  readonly distributionIdParameter: string;
}
