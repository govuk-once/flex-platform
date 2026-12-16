// The caller token: what the edge signs, a gateway verifies and the domain SDK reads. It is a
// compact JWS. Each of the three takes the token's lifetime, its algorithm and the names of its
// claims from here, so a change to any of them reaches all three or fails to compile.

import type { MockAnswers } from "./mock-answers.ts";

/** How long the edge signs a token for, in seconds. A gateway refuses one that claims longer. */
export const CALLER_TOKEN_TTL_SECONDS = 60;

/** The one algorithm a token is signed with, and the only one a gateway checks it with. */
export const CALLER_TOKEN_ALGORITHM = "EdDSA";

/**
 * Who the token is for: the environment's gateways, which each check it. Each environment's keys
 * are its own as well, so a token from one is refused by another's gateways twice over.
 */
export function callerTokenAudience(environment: string): string {
  return `flex:${environment}:gateways`;
}

/** The token's header. */
export interface CallerTokenHeader {
  readonly alg: typeof CALLER_TOKEN_ALGORITHM;
  readonly typ: "JWT";
  /** The signing key's ID, in the form `@repo/platform-contract/key-id` holds one to. */
  readonly kid: string;
}

/** The token's payload: every claim the edge signs. */
export interface CallerTokenPayload {
  /** The caller's ID, in the namespace of the service they use. */
  readonly pairwiseId: string;
  /** The service the caller uses, whose namespace `pairwiseId` is in. */
  readonly service: string;
  /** The caller's push ID. */
  readonly pushId: string;
  /** The domain the edge routed the request to, a name from the config. */
  readonly domain: string;
  /** The gateways the token is for: `callerTokenAudience`, for the environment. */
  readonly aud: string;
  /** When the token was signed, in seconds since the epoch. */
  readonly iat: number;
  /** When it stops being valid: `iat` and the token's lifetime. */
  readonly exp: number;
  /** CloudFront's ID for the request, so a gateway call traces to the request that made it. */
  readonly jti: string;
  /** The gateways whose mocks a test user chose, by id. Signed only with one in it. */
  readonly mockGateways?: readonly string[];
  /** The answers they chose from those mocks. Signed only with one in it. */
  readonly mockAnswers?: MockAnswers;
}

/** The name of a claim in the token's payload. */
export type CallerTokenClaim = keyof CallerTokenPayload;
