/** What the JWKS function is built with, in one environment. */
export interface JwksConfig {
  /** The table of public keys it publishes, which key rotation writes. */
  readonly publicKeysTable: string;
}
