// The published key set, as the distribution serves it, the JWKS function answers it and the JWKS
// invalidation function clears it.

/** Where the key set is published, on the Frontdoor's own name. */
export const JWKS_PATH = "/.well-known/jwks.json";

/**
 * How long a key set may be kept, in seconds: by CloudFront, and then again by whoever fetched it
 * from there.
 */
export const JWKS_MAX_AGE_SECONDS = 3600;
