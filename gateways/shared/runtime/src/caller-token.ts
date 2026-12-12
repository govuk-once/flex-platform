// Verifies the caller token: who a call is for, signed by the edge, which the domain passes on
// unchanged. Its claims are what an operation's secure bindings compare the input with.
//
// The token is a compact JWS, EdDSA over Ed25519 and nothing else. The keys are the edge's public
// keys, which key rotation keeps in a table in the frontdoor account. The gateway reads the table
// whole and keeps the keys for a minute, so a revoked key is refused within a minute. A key ID the
// gateway hasn't seen reads them again, but not more than once every ten seconds, so a caller can't
// make every call read them.
//
// Each key comes with the times it signs between, and verifies only a token issued in them. So a
// key made ahead of its time verifies nothing yet, and a key that has been replaced verifies
// nothing a token's life after, whether or not it has been removed.

import type { KeyObject } from "node:crypto";
import { createPublicKey, verify } from "node:crypto";

import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import type { KeyTableItem } from "@repo/key-tables/item";
import { KeysRefused } from "@repo/key-tables/keys-refused";
import { readPublicKeys } from "@repo/key-tables/public-keys-table";
import { scanKeyTable } from "@repo/key-tables/scan-key-table";
import { loggableErrorName } from "@repo/utils/loggable-error-name";
import type { Env } from "@repo/utils/required-env";
import { requiredEnv } from "@repo/utils/required-env";
import { startTimer } from "@repo/utils/start-timer";

import { AWS_REQUEST_HANDLER } from "./aws-request-handler.ts";
import { logCacheLoad } from "./cache-timing.ts";
import {
  checkLifetime,
  claimOf,
  CLOCK_TOLERANCE_SECONDS,
  invalid,
  readCaller,
  readKeyId,
  readPayload,
  readSignature,
  splitToken,
  type VerifyCallerToken,
} from "./caller-token-checks.ts";
import { GatewayError } from "./errors.ts";
import type { LogSink } from "./logging.ts";
import type { CacheLoadedDetails } from "./telemetry.ts";
import { readGatewayRegion } from "./upstream-target.ts";

export const CALLER_TOKEN_KEYS_TABLE_ENV = "FLEX_CALLER_TOKEN_KEYS_TABLE";
export const CALLER_TOKEN_KEYS_ENDPOINT_ENV = "FLEX_CALLER_TOKEN_KEYS_ENDPOINT";
export const CALLER_TOKEN_AUDIENCE_ENV = "FLEX_CALLER_TOKEN_AUDIENCE";

/** How long the gateway keeps the public keys before reading them again. */
export const KEYS_MAX_AGE_MS = 60 * 1000;

/** The least time between two reads of the public keys, whether or not the last one worked. */
export const KEYS_MIN_INTERVAL_MS = 10 * 1000;

/**
 * How long the gateway goes on with the keys it has while reads fail. A key revoked in that time is
 * one it can't know of, so after this it refuses every token until a read works. It bounds how long
 * a revoked key can be accepted while reads fail, and leaves room for a failed read to be retried
 * many times before any call fails.
 */
export const KEYS_MAX_STALE_MS = 5 * 60 * 1000;

/** One of the edge's public keys, and the times it signs between, in seconds since the epoch. */
export interface CallerTokenKey {
  readonly key: KeyObject;
  readonly signsFrom: number;
  /** Absent until the key that replaces it is scheduled. */
  readonly signsUntil?: number;
}

/** The edge's public keys, by key ID. A read made for the call is logged to `log`. */
export interface CallerTokenKeys {
  get(kid: string, log?: LogSink): Promise<CallerTokenKey | undefined>;
}

export interface CallerTokenVerifierOptions {
  readonly keys: CallerTokenKeys;
  /** The `aud` this environment's edge signs, which the token must name exactly. */
  readonly audience: string;
  readonly now?: () => number;
}

// Issued while the key signed. The edge switches keys at the moment the next starts.
function checkKeyWindow(iat: number, key: CallerTokenKey): void {
  if (iat < key.signsFrom - CLOCK_TOLERANCE_SECONDS) {
    throw invalid("key not yet signing");
  }
  if (
    key.signsUntil !== undefined &&
    iat > key.signsUntil + CLOCK_TOLERANCE_SECONDS
  ) {
    throw invalid("key replaced");
  }
}

export function createCallerTokenVerifier(
  options: CallerTokenVerifierOptions,
): VerifyCallerToken {
  const now = options.now ?? Date.now;

  return async (token, log) => {
    const jws = splitToken(token);
    const kid = readKeyId(jws.header);
    const signature = readSignature(jws.signature);

    const key = await options.keys.get(kid, log);
    if (key === undefined) throw invalid("unknown key");

    const signed = Buffer.from(`${jws.header}.${jws.payload}`);
    if (!verify(null, signed, key.key, signature)) throw invalid("signature");

    const payload = readPayload(jws.payload);
    if (claimOf(payload, "aud") !== options.audience) throw invalid("audience");

    checkKeyWindow(checkLifetime(payload, now() / 1000), key);

    return readCaller(payload);
  };
}

export interface CallerTokenKeysOptions {
  /** Reads every item of the public keys table. */
  readonly read: () => Promise<readonly KeyTableItem[]>;
  readonly now?: () => number;
}

// The public key as KMS made it: DER, as a SubjectPublicKeyInfo. Anything but Ed25519 is refused.
function ed25519Key(der: Uint8Array): KeyObject | undefined {
  try {
    const key = createPublicKey({
      key: Buffer.from(der),
      format: "der",
      type: "spki",
    });
    return key.asymmetricKeyType === "ed25519" ? key : undefined;
  } catch {
    return undefined;
  }
}

// Why a read failed, as a log may say it: the gateway's own reason, or the error's name, which
// for an answer from DynamoDB is AWS's code for it. No refusal of the gateway's own has the shape
// of a name, so one is never read as the other. Never anything of an item.
function readFailure(error: unknown): string {
  return error instanceof KeysRefused ? error.reason : loggableErrorName(error);
}

// The table as `@repo/key-tables` reads it: a key's item gives the key and the times it signs
// between. A table that was not written as rotation writes it refuses the read whole, and so does
// one that holds a key that isn't Ed25519.
function parseKeyItems(
  items: readonly KeyTableItem[],
): Map<string, CallerTokenKey> {
  return new Map(
    readPublicKeys(items).keys.map(
      ({ keyId, publicKey, activeFrom, activeUntil }) => {
        const key = ed25519Key(publicKey);
        if (key === undefined) throw new KeysRefused("item_not_a_key");
        return [
          keyId,
          {
            key,
            signsFrom: activeFrom,
            ...(activeUntil !== undefined && { signsUntil: activeUntil }),
          },
        ];
      },
    ),
  );
}

/**
 * The public keys, read once, kept for a minute, and read again sooner for a key ID they don't
 * hold, but never more than once in ten seconds. A read that fails keeps the keys the gateway has,
 * for five minutes from the last read that worked. With none, the call fails as INTERNAL, since
 * a caller can't have caused it. Each read is logged with how long it took, and one that fails
 * with why, so a table the gateway can't read shows before any call fails.
 */
export function createCallerTokenKeys(
  options: CallerTokenKeysOptions,
): CallerTokenKeys {
  const now = options.now ?? Date.now;
  let keys: Map<string, CallerTokenKey> | undefined;
  let readAt = Number.NEGATIVE_INFINITY;
  let triedAt = Number.NEGATIVE_INFINITY;
  let inFlight: Promise<void> | undefined;

  async function refresh(at: number, log?: LogSink): Promise<void> {
    const details: Pick<CacheLoadedDetails, "cache" | "refresh"> = {
      cache: "caller_token_keys",
      refresh: triedAt !== Number.NEGATIVE_INFINITY,
    };

    const elapsedMs = startTimer();

    triedAt = at;

    try {
      keys = parseKeyItems(await options.read());
      readAt = at;

      logCacheLoad(log, { ...details, durationMs: elapsedMs() });
    } catch (error) {
      // Neither the store's error nor the item that failed to parse is kept: the log says why
      // in a word. The call goes on with the keys it has.
      logCacheLoad(log, {
        ...details,
        durationMs: elapsedMs(),
        reason: readFailure(error),
      });
    }
  }

  return {
    async get(kid, log) {
      const at = now();
      const due =
        keys === undefined || at - readAt >= KEYS_MAX_AGE_MS || !keys.has(kid);
      if (due && at - triedAt >= KEYS_MIN_INTERVAL_MS) {
        // Logged through the call that started it, whichever calls then share it.
        inFlight ??= refresh(at, log).finally(() => {
          inFlight = undefined;
        });
      }
      // A call that needs a read waits for the one under way, whoever started it.
      if (due && inFlight !== undefined) await inFlight;
      // The read may have taken long enough to pass the limit, so the clock is read again.
      if (keys === undefined || now() - readAt >= KEYS_MAX_STALE_MS) {
        throw new GatewayError(
          "INTERNAL",
          "The caller token's keys could not be read",
        );
      }
      return keys.get(kid);
    },
  };
}

// A DynamoDB table's ARN, which names its region and account: the table is in the frontdoor's.
const TABLE_ARN =
  /^arn:aws[a-z-]*:dynamodb:([a-z0-9-]+):\d{12}:table\/[A-Za-z0-9_.-]{3,255}$/;

function tableArn(env: Env, region: string): string {
  const arn = requiredEnv(CALLER_TOKEN_KEYS_TABLE_ENV, env);
  const match = TABLE_ARN.exec(arn);
  if (match === null) {
    throw new Error(
      `Environment variable ${CALLER_TOKEN_KEYS_TABLE_ENV} must be a DynamoDB table's ARN`,
    );
  }
  // The endpoint reaches its own region's tables alone.
  if (match[1] !== region) {
    throw new Error(
      `Environment variable ${CALLER_TOKEN_KEYS_TABLE_ENV} must name a table in ${region}`,
    );
  }
  return arn;
}

// A hostname alone: no scheme, port or path. The gateway always calls it over HTTPS.
const HOSTNAME = /^(?:(?!-)[a-z0-9-]{1,63}(?<!-)\.)+[a-z][a-z0-9-]{0,62}$/;

function endpointUrl(env: Env): string {
  const name = requiredEnv(CALLER_TOKEN_KEYS_ENDPOINT_ENV, env);
  if (!HOSTNAME.test(name)) {
    throw new Error(
      `Environment variable ${CALLER_TOKEN_KEYS_ENDPOINT_ENV} must be an endpoint's name`,
    );
  }
  return `https://${name}`;
}

/**
 * The verifier as deployed: the keys from the table the deployment names by ARN, in the frontdoor
 * account, and the audience it names. Nothing is read until the first call.
 *
 * DynamoDB's interface endpoint has no private DNS, so the SDK's usual name for DynamoDB doesn't
 * reach it, and the DNS allowlist refuses it. Every read goes to the endpoint's own name instead.
 */
export function readCallerTokenVerifier(
  env: Env = process.env,
): VerifyCallerToken {
  const region = readGatewayRegion(env);
  const table = tableArn(env, region);
  const endpoint = endpointUrl(env);
  const audience = requiredEnv(CALLER_TOKEN_AUDIENCE_ENV, env);
  const dynamodb = new DynamoDBClient({
    region,
    endpoint,
    requestHandler: AWS_REQUEST_HANDLER,
  });
  return createCallerTokenVerifier({
    audience,
    keys: createCallerTokenKeys({
      read: () => scanKeyTable(dynamodb, table),
    }),
  });
}
