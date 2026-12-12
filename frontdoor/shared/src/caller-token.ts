// The caller token's keys, as key rotation writes them and Lambda@Edge reads them. The token
// itself, as the edge, the gateways and a domain agree on it, is `@repo/platform-contract/caller-token`.

/**
 * The encryption context's `purpose`, which every encrypted signing key is bound to, beside its
 * `kid`. The edge's role may decrypt only with it.
 */
export const SIGNING_KEY_PURPOSE = "flex-caller-token";
