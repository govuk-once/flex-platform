import type { KeyPolicy } from "../src/function/policy.ts";

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

/** A policy to run rotation with: a key used for a week, and kept five minutes after. */
export const POLICY: KeyPolicy = {
  keyPairSpec: "ECC_NIST_EDWARDS25519",
  purpose: "example-purpose",
  periodMs: 7 * 24 * HOUR,
  minimumLeadMs: HOUR,
  retiredKeptMs: 5 * MINUTE,
  revokedKeptMs: 24 * HOUR,
};
