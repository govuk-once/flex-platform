// The kinds of key the frontdoor keeps, and what is particular to each. Key rotation's code is the
// same for every kind: each kind's function is built with its policy from here.

import type { KeyPolicy } from "@repo/frontdoor-key-rotation";
import { SIGNING_KEY_PURPOSE } from "@repo/frontdoor-shared";
import { SEALING_KEY_PURPOSE } from "@repo/frontdoor-shared/sealed-value";

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** What is particular to one kind of key. */
export interface KeyKindDefinition {
  /** What the kind's KMS key says it is for, where KMS lists it. */
  readonly description: string;
  /** What a key is, what KMS binds it to, and how long each lasts. */
  readonly policy: KeyPolicy;
}

/** Every kind of key, by the name its KMS key, its tables and its rotation use. */
export const KEY_KINDS = {
  // The caller token's keys. A gateway accepts a key only for a token issued while it signs, so a
  // key that has stopped is worth nothing a token's life later, and is kept only until then.
  "caller-token": {
    description: "Wraps the private keys the edge signs the caller token with",
    policy: {
      keyPairSpec: "ECC_NIST_EDWARDS25519",
      purpose: SIGNING_KEY_PURPOSE,
      periodMs: 7 * DAY,
      // Longer than an edge goes between reads of its keys, and than a gateway keeps the public
      // keys.
      minimumLeadMs: HOUR,
      // A token's life, with room to spare.
      retiredKeptMs: 5 * MINUTE,
      revokedKeptMs: DAY,
    },
  },
  // The sealing keys: an external system encrypts a value to the public key, so it passes through
  // the app unread. A value sealed just before a key stops, or to a copy of the key set that a
  // cache still held, is opened after it, so a key that has stopped is kept for days.
  sealing: {
    description: "Wraps the sealing keys' private keys",
    policy: {
      keyPairSpec: "RSA_4096",
      purpose: SEALING_KEY_PURPOSE,
      periodMs: 90 * DAY,
      // The edge reads the keys for each sealed value, and holds none ahead of its start. So this
      // only keeps a key made late from being published the moment it is written.
      minimumLeadMs: HOUR,
      retiredKeptMs: 7 * DAY,
      revokedKeptMs: DAY,
    },
  },
} as const satisfies Record<string, KeyKindDefinition>;

export type KeyKind = keyof typeof KEY_KINDS;
