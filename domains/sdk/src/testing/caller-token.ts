// The caller token a test's request carries, in place of the one the Frontdoor signs. It holds
// every claim and time the edge signs, so a gateway's in-process mock holds it to every check the
// gateway makes but those that need the edge's key. Its signature is the length of one, and
// nothing checks it: there is no key in a unit test.

import { randomUUID } from "node:crypto";

import {
  CALLER_TOKEN_ALGORITHM,
  CALLER_TOKEN_TTL_SECONDS,
  callerTokenAudience,
  type CallerTokenHeader,
  type CallerTokenPayload,
} from "@repo/platform-contract/caller-token";
import { keyIdFor } from "@repo/platform-contract/key-id";
import type { MockAnswers } from "@repo/platform-contract/mock-answers";

// Ed25519's, which the gateway checks the length of.
const SIGNATURE = Buffer.alloc(64).toString("base64url");

const segment = (value: object) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");

export interface TokenCaller {
  /** The caller's name, which is their pairwise ID. */
  readonly name: string;
  /** The domain the request is for, which the edge signs as the one it routed the request to. */
  readonly domain: string;
  /** The ids of the gateways whose mocks answer them. */
  readonly mockGateways: readonly string[];
  /** The answers the test chose from those mocks. */
  readonly mockAnswers: MockAnswers;
}

export function testCallerToken(
  { name, domain, mockGateways, mockAnswers }: TokenCaller,
  now = Date.now(),
): string {
  const iat = Math.floor(now / 1000);

  // As the edge writes each, by the contract it signs to.
  const header: CallerTokenHeader = {
    alg: CALLER_TOKEN_ALGORITHM,
    typ: "JWT",
    kid: keyIdFor(new Date(now)),
  };
  const payload: CallerTokenPayload = {
    pairwiseId: name,
    service: "app",
    pushId: `${name}-push-id`,
    aud: callerTokenAudience("test"),
    iat,
    // Each request gets its own token.
    exp: iat + CALLER_TOKEN_TTL_SECONDS,
    jti: randomUUID(),
    domain,
    // The edge signs each of these only with something in it.
    ...(mockGateways.length > 0 ? { mockGateways } : {}),
    ...(Object.keys(mockAnswers).length > 0 ? { mockAnswers } : {}),
  };

  return [segment(header), segment(payload), SIGNATURE].join(".");
}
