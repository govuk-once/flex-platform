// The caller token: who a request is for, signed by the edge, which a domain passes on to the
// gateways it calls and each gateway verifies.
//
// The edge holds the keys: the one signing now and, from an hour before it starts, the one
// scheduled next. It signs with the latest that has started and not stopped, so every edge switches
// at the same moment, without a read. It reads the keys from the private keys table in the signing
// region every five minutes, wherever it runs, and decrypts with KMS only a key it doesn't hold
// yet, so a revocation reaches every edge within minutes.

import { type KeyObject, sign } from "node:crypto";

import type { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import type { KMSClient } from "@aws-sdk/client-kms";
import { SIGNING_KEY_PURPOSE } from "@repo/frontdoor-shared";
import { activeAt, type KeyTimes } from "@repo/key-tables/key-times";
import type { PrivateKey } from "@repo/key-tables/private-keys-table";
import {
  CALLER_TOKEN_ALGORITHM,
  CALLER_TOKEN_TTL_SECONDS,
  type CallerTokenHeader,
  type CallerTokenPayload,
} from "@repo/platform-contract/caller-token";
import { keptWhile } from "@repo/utils/kept-while";
import { loggableErrorName } from "@repo/utils/loggable-error-name";

import { decryptPrivateKey, readPrivateKeys } from "./private-keys.ts";
import type { DerivePushId } from "./push-id.ts";

/** How long the edge signs with the keys it holds before reading them again. */
export const SIGNING_KEY_REFRESH_MS = 5 * 60 * 1000;

/** How long the edge goes on with what it has after a read that failed or fell short. */
export const SIGNING_KEY_RETRY_MS = 30 * 1000;

/**
 * How long before a key starts the edge decrypts it: many reads, and the least notice key rotation
 * gives. A key is scheduled days ahead, and few instances that see it then live to sign with it.
 */
export const SIGNING_KEY_LEAD_MS = 60 * 60 * 1000;

export interface LoadedSigningKey {
  readonly kid: string;
  readonly key: KeyObject;
}

/** The key that signs at a moment, in seconds since the epoch, which is a token's `iat`. */
export interface ChosenSigningKey extends LoadedSigningKey {
  readonly at: number;
}

/** Told the error's name when a read of the keys fails and the edge signs with what it holds. */
export type OnSigningKeysReadFailed = (reason: string) => void;

/** The key to sign with now. A failed read is reported once, to the next request. */
export type LoadSigningKey = (
  onReadFailed?: OnSigningKeysReadFailed,
) => Promise<ChosenSigningKey>;

interface HeldKey extends LoadedSigningKey, KeyTimes {}

// The keys as last read, and when to read them again.
interface HeldKeys {
  readonly keys: readonly HeldKey[];
  readonly until: number;
}

export interface SigningKeyLoaderOptions {
  /** DynamoDB and KMS in the signing region, where the table and the KMS key are. */
  readonly dynamodb: Pick<DynamoDBClient, "send">;
  readonly kms: Pick<KMSClient, "send">;
  /** The caller token's private keys table. */
  readonly tableName: string;
  readonly now?: () => number;
}

/**
 * Loads the keys to sign with, keeps them, and gives the one that signs now. A read that fails
 * keeps the keys the edge has, which hold the next key in its last hour; with none that has
 * started, it fails the request, so nothing unsigned is forwarded. A read that leaves out a key it
 * can't decrypt yet, or finds none that has started, is tried again in 30 seconds.
 */
export function createSigningKeyLoader(
  options: SigningKeyLoaderOptions,
): LoadSigningKey {
  const now = options.now ?? Date.now;
  let nextAttempt = 0;
  // A failed read's reason, until a request reports it.
  let unreported: string | undefined;

  // Between reads, and after a failed one, the edge goes on with the keys it holds.
  const keys = keptWhile<HeldKeys>(
    async (held) => {
      const at = now();
      if (at < nextAttempt) {
        if (held !== undefined) return held;
        throw new Error("No signing key: the last read failed");
      }
      try {
        const { keys, leftOut } = await read(options, held?.keys ?? [], at);
        if (leftOut !== undefined) unreported = loggableErrorName(leftOut);
        // The table is the authority, so a read with no key to sign with still replaces those held.
        // It is only read again sooner.
        const complete =
          leftOut === undefined &&
          keys.some((key) => activeAt(key, Math.floor(at / 1000)));
        return {
          keys,
          until:
            at + (complete ? SIGNING_KEY_REFRESH_MS : SIGNING_KEY_RETRY_MS),
        };
      } catch (error) {
        nextAttempt = at + SIGNING_KEY_RETRY_MS;
        // With no keys to fall back on, the request fails and logs where.
        if (held === undefined) throw error;
        unreported = loggableErrorName(error);
        return held;
      }
    },
    ({ until }) => now() < until,
  );

  return async (onReadFailed) => {
    const at = Math.floor(now() / 1000);
    const held = await keys();
    if (unreported !== undefined) {
      onReadFailed?.(unreported);
      unreported = undefined;
    }
    const signing = held.keys
      .filter((key) => activeAt(key, at))
      .sort((a, b) => b.activeFrom - a.activeFrom)[0];
    if (signing === undefined) throw new Error("No signing key has started");
    return { kid: signing.kid, key: signing.key, at };
  };
}

interface KeysRead {
  readonly keys: HeldKey[];
  /** Why a key that hasn't started couldn't be decrypted. */
  readonly leftOut?: unknown;
}

async function read(
  { dynamodb, kms, tableName }: SigningKeyLoaderOptions,
  held: readonly HeldKey[],
  at: number,
): Promise<KeysRead> {
  // Signing from part of the table could miss the newest key, so the read is the whole table.
  const stored = await readPrivateKeys(dynamodb, tableName);

  // A key ID names one key pair, so a key already decrypted is the same key.
  const loaded = new Map(held.map((key) => [key.kid, key.key]));
  const seconds = Math.floor(at / 1000);
  const due = Math.floor((at + SIGNING_KEY_LEAD_MS) / 1000);
  const keys = await Promise.all(
    stored
      // The table also holds keys that have stopped, until rotation removes them.
      .filter(
        ({ activeFrom, activeUntil }) =>
          activeFrom <= due &&
          (activeUntil === undefined || activeUntil > seconds),
      )
      .map(async (key): Promise<HeldKey | { leftOut: unknown }> => {
        let decrypted = loaded.get(key.keyId);
        try {
          decrypted ??= await decrypt(kms, key);
        } catch (error) {
          // A started key may be needed now, so it fails the read. A later one is tried again.
          if (key.activeFrom <= seconds) throw error;
          return { leftOut: error };
        }
        return {
          kid: key.keyId,
          activeFrom: key.activeFrom,
          ...(key.activeUntil !== undefined && {
            activeUntil: key.activeUntil,
          }),
          key: decrypted,
        };
      }),
  );
  const leftOut = keys.find((key) => "leftOut" in key);
  return {
    keys: keys.filter((key) => "kid" in key),
    ...(leftOut !== undefined && { leftOut: leftOut.leftOut }),
  };
}

async function decrypt(
  kms: Pick<KMSClient, "send">,
  stored: PrivateKey,
): Promise<KeyObject> {
  const key = await decryptPrivateKey(kms, stored, SIGNING_KEY_PURPOSE);
  if (key.asymmetricKeyType !== "ed25519") {
    throw new Error("The signing key is not an Ed25519 key");
  }
  return key;
}

/** The claims a request gives the signer. It sets the rest itself. */
export type CallerTokenClaims = Pick<
  CallerTokenPayload,
  "pairwiseId" | "domain" | "jti" | "mockGateways" | "mockAnswers"
>;

/** Signs a request's claims, telling the request if the keys couldn't be read. */
export type SignCallerToken = (
  claims: CallerTokenClaims,
  onKeysReadFailed?: OnSigningKeysReadFailed,
) => Promise<string>;

export interface CallerTokenSignerOptions {
  readonly loadKey: LoadSigningKey;
  /** The caller's push ID, which every token holds: without one, nothing is signed. */
  readonly derivePushId: DerivePushId;
  /** The gateways the token is for, which each checks. */
  readonly audience: string;
}

const base64url = (value: unknown) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");

/**
 * The service the caller uses, whose namespace `pairwiseId` is in: One Login gives each service
 * its own pairwise IDs. The app is the one service the Frontdoor serves.
 */
export const CALLER_SERVICE = "app";

/** Signs a compact JWS: EdDSA, the key's ID, and the caller's values with a minute to live. */
export function createCallerTokenSigner(
  options: CallerTokenSignerOptions,
): SignCallerToken {
  return async (
    { pairwiseId, domain, jti, mockGateways = [], mockAnswers = {} },
    onKeysReadFailed,
  ) => {
    // Together, so a cold start waits for the slower of the two reads, not for both.
    // The token is issued at the moment its key was chosen for, however long they take, since a
    // gateway holds `iat` to the key's times.
    const [{ kid, key, at: iat }, pushId] = await Promise.all([
      options.loadKey(onKeysReadFailed),
      options.derivePushId(pairwiseId),
    ]);
    // Each held to the contract, which a gateway and a domain read the token by: a field or a
    // claim it doesn't name fails to compile.
    const header: CallerTokenHeader = {
      alg: CALLER_TOKEN_ALGORITHM,
      typ: "JWT",
      kid,
    };
    const payload: CallerTokenPayload = {
      pairwiseId,
      service: CALLER_SERVICE,
      pushId,
      domain,
      aud: options.audience,
      iat,
      exp: iat + CALLER_TOKEN_TTL_SECONDS,
      jti,
      ...(mockGateways.length > 0 && { mockGateways }),
      ...(Object.keys(mockAnswers).length > 0 && { mockAnswers }),
    };
    const input = `${base64url(header)}.${base64url(payload)}`;
    const signature = sign(null, Buffer.from(input), key).toString("base64url");
    return `${input}.${signature}`;
  };
}
