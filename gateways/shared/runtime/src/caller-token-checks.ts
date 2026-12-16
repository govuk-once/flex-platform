// The checks of a caller token that need no key: its form, its header, its times and its claims.
// The gateway's verifier makes them around the ones that do, and a gateway client's in-process mock
// makes them alone, so a test's token is held to everything the gateway holds a token to but its
// signature. Nothing here reaches AWS, so the mock can take it without the rest of the runtime.

import { isCanonicalBase64url } from "@repo/cloudfront-js-utils/is-canonical-base64url";
import { isPlatformName } from "@repo/cloudfront-js-utils/is-platform-name";
import { jwtSegmentObject } from "@repo/cloudfront-js-utils/jwt-segment-object";
import type { SecureClaims } from "@repo/gateway-core";
import { SECURE_CLAIMS } from "@repo/gateway-core";
import {
  CALLER_TOKEN_ALGORITHM,
  CALLER_TOKEN_TTL_SECONDS,
  type CallerTokenClaim,
  type CallerTokenHeader,
} from "@repo/platform-contract/caller-token";
import { isKeyId } from "@repo/platform-contract/key-id";
import type { MockAnswers } from "@repo/platform-contract/mock-answers";
import { isFrontdoorRequestId } from "@repo/utils/is-frontdoor-request-id";
import { isRecord } from "@repo/utils/is-record";
import { ownValue } from "@repo/utils/own-value";

import { GatewayError } from "./errors.ts";
import type { LogSink } from "./logging.ts";

/** How far the gateway's clock may be from the edge's. */
export const CLOCK_TOLERANCE_SECONDS = 5;

// A token is a few hundred characters. Anything far longer isn't one, and isn't decoded.
const MAX_TOKEN_LENGTH = 4096;

// RFC 8032 fixes the length.
const ED25519_SIGNATURE_BYTES = 64;

export interface VerifiedCaller {
  readonly claims: SecureClaims;
  /** The token's `jti`: CloudFront's ID for the request that made the call. */
  readonly tokenId: string;
  /**
   * The domain the edge routed that request to. It shows the call was made with a token issued
   * for that domain's request, not that the domain's own code made it, so it is only logged.
   */
  readonly domain: string;
  /**
   * The gateways whose mocks a test user chose, by id, which the edge signs only for a test user.
   * Empty for every other caller. A gateway's mock answers only a caller who chose it.
   */
  readonly mockGateways: readonly string[];
  /**
   * The answers they chose from those mocks, by gateway and then by operation. Empty for every other
   * caller. Only a gateway's mock reads it.
   */
  readonly mockAnswers: MockAnswers;
}

export type VerifyCallerToken = (
  token: string | undefined,
  log?: LogSink,
) => Promise<VerifiedCaller>;

// The message names the check that failed, never a value from the token.
export function invalid(check: string): GatewayError {
  return new GatewayError(
    "SECURE_SIGNATURE_INVALID",
    `Caller token refused: ${check}`,
  );
}

export interface CompactJws {
  readonly header: string;
  readonly payload: string;
  readonly signature: string;
}

export function splitToken(token: string | undefined): CompactJws {
  // A domain that forgot the token, not one that tampered with it.
  if (token === undefined || token.length === 0) {
    throw new GatewayError(
      "UNAUTHENTICATED",
      "The call carries no caller token",
    );
  }
  if (token.length > MAX_TOKEN_LENGTH) throw invalid("too long");

  const segments = token.split(".");
  if (segments.length !== 3) throw invalid("not a compact JWS");
  const [header = "", payload = "", signature = ""] = segments;

  return { header, payload, signature };
}

// A header field and a claim, each read by the name the edge signs it under: a name the contract
// doesn't hold fails to compile here.
const headerField = (
  header: Record<string, unknown>,
  name: keyof CallerTokenHeader,
): unknown => ownValue(header, name);

/** A claim the token's payload holds itself, by the name the edge signs it under. */
export const claimOf = (
  payload: Record<string, unknown>,
  name: CallerTokenClaim,
): unknown => ownValue(payload, name);

export function readKeyId(encodedHeader: string): string {
  const header = jwtSegmentObject(encodedHeader);
  if (header === undefined) throw invalid("header");
  // Pinned: the header never chooses how the token is checked.
  if (headerField(header, "alg") !== CALLER_TOKEN_ALGORITHM) {
    throw invalid("algorithm");
  }
  // Not a field the edge signs, so any at all is refused.
  if (ownValue(header, "crit") !== undefined) throw invalid("critical header");

  const kid = headerField(header, "kid");
  // Checked before it is looked up, since a caller chose it.
  if (typeof kid !== "string" || !isKeyId(kid)) throw invalid("key ID");

  return kid;
}

// Base64url as every encoder writes it, so one token has one form, and an Ed25519 signature's
// length.
export function readSignature(segment: string): Buffer {
  const signature = isCanonicalBase64url(segment)
    ? Buffer.from(segment, "base64url")
    : undefined;
  if (signature?.length !== ED25519_SIGNATURE_BYTES) throw invalid("signature");
  return signature;
}

export function readPayload(segment: string): Record<string, unknown> {
  const payload = jwtSegmentObject(segment);
  if (payload === undefined) throw invalid("payload");
  return payload;
}

/** The token's `iat`, once its times are a minute's life that hasn't ended. */
export function checkLifetime(
  payload: Record<string, unknown>,
  seconds: number,
): number {
  const iat = claimOf(payload, "iat");
  const exp = claimOf(payload, "exp");
  if (typeof iat !== "number" || typeof exp !== "number") {
    throw invalid("times");
  }
  // The edge signs a token for this long. One that claims longer was not signed as the edge signs.
  if (exp - iat > CALLER_TOKEN_TTL_SECONDS) throw invalid("lifetime");
  if (iat > seconds + CLOCK_TOLERANCE_SECONDS) throw invalid("issued later");
  if (exp <= seconds - CLOCK_TOLERANCE_SECONDS) throw invalid("expired");
  return iat;
}

export function readCaller(payload: Record<string, unknown>): VerifiedCaller {
  // CloudFront's request ID, which the edge signs as `jti`, and the gateway logs.
  const tokenId = claimOf(payload, "jti");
  if (!isFrontdoorRequestId(tokenId)) {
    throw invalid("token ID");
  }

  const domain = claimOf(payload, "domain");

  if (typeof domain !== "string" || !isPlatformName(domain)) {
    throw invalid("claim domain");
  }

  const claims: Record<string, string> = {};
  for (const claim of SECURE_CLAIMS) {
    const value = claimOf(payload, claim);
    if (typeof value !== "string" || value.length === 0) {
      throw invalid(`claim ${claim}`);
    }
    claims[claim] = value;
  }

  const mockGateways = readMockGateways(payload);

  return {
    claims: claims as SecureClaims,
    tokenId,
    domain,
    mockGateways,
    mockAnswers: readMockAnswers(payload, mockGateways),
  };
}

// Absent for every caller but a test user who chose mocks. The edge signs it only with a gateway in
// it, so an empty list wasn't signed as the edge signs.
function readMockGateways(payload: Record<string, unknown>): readonly string[] {
  const value = claimOf(payload, "mockGateways");
  if (value === undefined) return [];
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    !value.every((id) => typeof id === "string" && id.length > 0)
  ) {
    throw invalid("claim mockGateways");
  }
  return value as string[];
}

// Absent for every caller but a test user who chose answers. The edge signs it only with an answer
// in it, each from a gateway whose mock they chose, so anything else wasn't signed as the edge signs.
function readMockAnswers(
  payload: Record<string, unknown>,
  mockGateways: readonly string[],
): MockAnswers {
  const value = claimOf(payload, "mockAnswers");
  if (value === undefined) return {};
  const held = isRecord(value) ? Object.entries(value) : [];
  if (
    held.length === 0 ||
    !held.every(
      ([id, answers]) => mockGateways.includes(id) && isChoice(answers),
    )
  ) {
    throw invalid("claim mockAnswers");
  }
  return value as MockAnswers;
}

// An answer for at least one operation.
function isChoice(value: unknown): boolean {
  const answers = isRecord(value) ? Object.values(value) : [];
  return (
    answers.length > 0 &&
    answers.every((answer) => typeof answer === "string" && answer.length > 0)
  );
}

/**
 * The caller a token names, held to every check the gateway makes but those that need its key: the
 * signature, the key it names, when that key signs, and the audience. Only a gateway client's
 * in-process mock reads a token this way, in a domain's unit tests, where there is no key. A
 * gateway or a deployed mock never does.
 */
export function readUnverifiedCaller(
  token: string | undefined,
  now: () => number = Date.now,
): VerifiedCaller {
  const jws = splitToken(token);
  readKeyId(jws.header);
  readSignature(jws.signature);
  const payload = readPayload(jws.payload);
  checkLifetime(payload, now() / 1000);
  return readCaller(payload);
}
