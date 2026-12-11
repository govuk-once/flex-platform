/** What the JWKS function is built with, in one environment. */
export interface JwksConfig {
  /** The table of public keys it publishes, which key rotation writes. */
  readonly publicKeysTable: string;
}

/** What a function URL takes as its answer. */
export interface FunctionUrlResult {
  readonly statusCode: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}
