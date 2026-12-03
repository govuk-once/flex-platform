// What differs between kinds of key: what a key is, what KMS binds it to, and how long each lasts.
// Rotation itself is the same for every kind, and this package names none: whoever builds the
// function gives it its policy.

import type { DataKeyPairSpec } from "@aws-sdk/client-kms";

export interface KeyPolicy {
  /** The key pair KMS makes. */
  readonly keyPairSpec: DataKeyPairSpec;
  /**
   * The encryption context's `purpose`, which every private key is bound to, beside its key ID. A
   * role may be given decryption for one purpose alone.
   */
  readonly purpose: string;
  /** How long a key is used before the next replaces it. */
  readonly periodMs: number;
  /**
   * The least time between making a key and its first use: longer than a reader goes between reads
   * of the keys, with every run until then to retry a failed write. Normally a key is made a whole
   * period ahead.
   */
  readonly minimumLeadMs: number;
  /** How long a key is kept after it stops. */
  readonly retiredKeptMs: number;
  /**
   * How long a revoked key's ID is kept, so a revocation run again, such as by a person who didn't
   * hear that the first succeeded, is answered as done rather than refused.
   */
  readonly revokedKeptMs: number;
}
