// Unsealing: decrypting a sealed value with the sealing key it names.
//
// The edge reads the sealing private keys for every sealed request, and keeps no copy of the
// table. So the read decides which keys unseal: a key rotation has removed or revoked unseals
// nothing from the first sealed request after it. A request with no sealed value reads nothing.

import type { KeyObject } from "node:crypto";

import type { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import type { KMSClient } from "@aws-sdk/client-kms";
import { SEALING_KEY_PURPOSE } from "@repo/frontdoor-shared/sealed-value";

import { decryptPrivateKey, readPrivateKeys } from "./private-keys.ts";
import {
  decryptSealedValue,
  type SealedRejectionReason,
  type SealedValue,
} from "./sealed-value.ts";

export interface SealingKeyLoaderOptions {
  /** DynamoDB and KMS in the signing region, where the table and the KMS key are. */
  readonly dynamodb: Pick<DynamoDBClient, "send">;
  readonly kms: Pick<KMSClient, "send">;
  /** The sealing private keys table. */
  readonly tableName: string;
  readonly now?: () => number;
}

/** The key a sealed value names, or why it has none. A failed read or decrypt is thrown. */
export type LoadSealingKey = (
  kid: string,
) => Promise<
  | { readonly key: KeyObject }
  | { readonly reason: "unknown_key" | "key_not_started" }
>;

/**
 * Reads the sealing private keys, whole and consistently, each time it is asked for a key. It
 * keeps each private key it has decrypted, by key ID, for as long as the reads return it, so it
 * calls KMS once for a key. A key that has stopped still unseals, until rotation removes it.
 */
export function createSealingKeyLoader(
  options: SealingKeyLoaderOptions,
): LoadSealingKey {
  const now = options.now ?? Date.now;
  const decrypted = new Map<string, KeyObject>();

  return async (kid) => {
    const stored = await readPrivateKeys(
      options.dynamodb,
      options.tableName,
      true,
    );
    // A key the read didn't return never unseals again, whatever the edge holds.
    const returned = new Set(stored.map((key) => key.keyId));
    for (const held of decrypted.keys()) {
      if (!returned.has(held)) decrypted.delete(held);
    }

    const named = stored.find((key) => key.keyId === kid);
    if (named === undefined) return { reason: "unknown_key" };
    if (named.activeFrom > Math.floor(now() / 1000)) {
      return { reason: "key_not_started" };
    }

    const held = decrypted.get(kid);
    if (held !== undefined) return { key: held };
    const key = await decryptPrivateKey(
      options.kms,
      named,
      SEALING_KEY_PURPOSE,
    );
    if (key.asymmetricKeyType !== "rsa") {
      throw new Error("The sealing key is not an RSA key");
    }
    decrypted.set(kid, key);
    return { key };
  };
}

/** A sealed value, unsealed, or why it was refused. */
export type Unsealed =
  | {
      /** The value, as base64url with no padding. */
      readonly value: string;
      /** The key that unsealed it, which the read returned. */
      readonly kid: string;
    }
  | {
      readonly reason: SealedRejectionReason;
      /** The key the value names, only once it matched a key the read returned. */
      readonly kid?: string;
    };

export type Unseal = (sealed: SealedValue) => Promise<Unsealed>;

export function createUnsealer(loadKey: LoadSealingKey): Unseal {
  return async (sealed) => {
    const { kid } = sealed;
    const loaded = await loadKey(kid);
    if ("reason" in loaded) {
      return loaded.reason === "unknown_key"
        ? { reason: loaded.reason }
        : { reason: loaded.reason, kid };
    }
    const value = decryptSealedValue(sealed, loaded.key);
    if (value === undefined) return { reason: "undecryptable", kid };
    return { value: Buffer.from(value).toString("base64url"), kid };
  };
}
