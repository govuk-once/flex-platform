/** What the JWKS function is built with, in one environment. */
export interface JwksConfig {
  /** The table of public keys it publishes, which key rotation writes. */
  readonly publicKeysTable: string;
}

/** Where the key set is published, on the Frontdoor's own name. */
export const JWKS_PATH = "/.well-known/jwks.json";

/**
 * How long a key set may be kept, in seconds: by CloudFront, and then again by whoever fetched it
 * from there.
 */
export const JWKS_MAX_AGE_SECONDS = 3600;

/** What a function URL takes as its answer. */
export interface FunctionUrlResult {
  readonly statusCode: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}
