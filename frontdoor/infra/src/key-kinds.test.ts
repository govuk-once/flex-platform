import { describe, expect, it } from "vitest";

import { KEY_KINDS } from "./key-kinds.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

describe("KEY_KINDS", () => {
  it("makes a caller token key an Ed25519 pair, used for 7 days, kept 5 minutes after, and its revocation a day", () => {
    expect(KEY_KINDS["caller-token"].policy).toEqual({
      keyPairSpec: "ECC_NIST_EDWARDS25519",
      purpose: "flex-caller-token",
      periodMs: 7 * DAY,
      minimumLeadMs: HOUR,
      retiredKeptMs: 5 * MINUTE,
      revokedKeptMs: DAY,
    });
  });

  it("makes a sealing key an RSA 4096 pair, used for 90 days, kept 7 after, and its revocation a day", () => {
    expect(KEY_KINDS.sealing.policy).toEqual({
      keyPairSpec: "RSA_4096",
      purpose: "flex-sealing",
      periodMs: 90 * DAY,
      minimumLeadMs: HOUR,
      retiredKeptMs: 7 * DAY,
      revokedKeptMs: DAY,
    });
  });

  it("gives each kind a purpose of its own, so one kind's reader decrypts no other kind's keys", () => {
    const purposes = Object.values(KEY_KINDS).map(
      ({ policy }) => policy.purpose,
    );

    expect(new Set(purposes).size).toBe(purposes.length);
  });

  it("says what each kind's KMS key wraps", () => {
    expect(
      Object.entries(KEY_KINDS).map(([kind, { description }]) => [
        kind,
        description,
      ]),
    ).toEqual([
      [
        "caller-token",
        "Wraps the private keys the edge signs the caller token with",
      ],
      ["sealing", "Wraps the sealing keys' private keys"],
    ]);
  });
});
