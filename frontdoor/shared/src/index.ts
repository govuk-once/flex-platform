// What the frontdoor's functions and its infra share. The CloudFront Function bundles this
// package, so all of it runs in that runtime.
//
// A sealed value's form is `./sealed-value`, an entry of its own: a bundler keeps a trace of every
// module an entry names, so here it would change the bundle of each function that reads no sealed
// value. Where the key set is published is `./jwks`, for the same reason.
export { ALLOWED_METHODS } from "./allowed-methods.ts";
export type { BearerTokenRejection } from "./bearer-token.ts";
export { bearerToken } from "./bearer-token.ts";
export {
  CALLER_TOKEN_TTL_SECONDS,
  callerTokenAudience,
  isKeyId,
  keyIdFor,
  SIGNING_KEY_PURPOSE,
  SIGNING_KEY_REGION,
} from "./caller-token.ts";
export type { PrivateKeyItem } from "./key-tables.ts";
export { MOCK_GATEWAYS_HEADER } from "./mock-gateways.ts";
export { isRoutable } from "./routable-path.ts";
export type { TrustedIssuer } from "./trusted-issuer.ts";
