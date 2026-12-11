// The caller token a test's request carries, in place of the one the Frontdoor signs. It holds
// every claim and time the edge signs, so a gateway's in-process mock holds it to every check the
// gateway makes but those that need the edge's key. Its signature is the length of one, and
// nothing checks it: there is no key in a unit test.

import { randomUUID } from "node:crypto";

// The edge signs a token for a minute, and each request gets its own.
const LIFETIME_SECONDS = 60;

// Ed25519's, which the gateway checks the length of.
const SIGNATURE = Buffer.alloc(64).toString("base64url");

const segment = (value: object) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");

// As key rotation names a key, from the time it was made, such as `20261209T120000Z`.
const keyId = (at: Date) =>
  `${at.toISOString().slice(0, 19).replaceAll(/[-:]/g, "")}Z`;

export interface TokenCaller {
  /** The caller's name, which is their pairwise ID. */
  readonly name: string;
  /** The domain the request is for, which the edge signs as the one it routed the request to. */
  readonly domain: string;
  /** The ids of the gateways whose mocks answer them. */
  readonly mockGateways: readonly string[];
}

export function testCallerToken(
  { name, domain, mockGateways }: TokenCaller,
  now = Date.now(),
): string {
  const iat = Math.floor(now / 1000);

  return [
    segment({ alg: "EdDSA", typ: "JWT", kid: keyId(new Date(now)) }),
    segment({
      pairwiseId: name,
      service: "app",
      pushId: `${name}-push-id`,
      aud: "flex:test:gateways",
      iat,
      exp: iat + LIFETIME_SECONDS,
      jti: randomUUID(),
      domain,
      // The edge signs the claim only with a gateway in it.
      ...(mockGateways.length > 0 ? { mockGateways } : {}),
    }),
    SIGNATURE,
  ].join(".");
}
