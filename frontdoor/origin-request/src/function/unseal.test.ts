import { generateKeyPairSync } from "node:crypto";

import { assert, describe, expect, it } from "vitest";

import {
  type FakeSealingAws,
  fakeSealingAws,
  seal,
  SEALING_TABLE,
  sealingKey,
  type SealingTestKey,
  withPart,
} from "../../test/sealing.ts";
import { readSealedValue } from "./sealed-value.ts";
import { createSealingKeyLoader, createUnsealer } from "./unseal.ts";

const NOW_SECONDS = 1_800_000_000;

const KEY = sealingKey("20261106T120000Z");
const OTHER = sealingKey("20261107T120000Z");

// A value that must reach no log and no error.
const VALUE = "SYNTHETIC_SEALED_VALUE";

function unsealer(aws: FakeSealingAws, now = () => NOW_SECONDS * 1000) {
  const unseal = createUnsealer(
    createSealingKeyLoader({
      dynamodb: aws.dynamodb,
      kms: aws.kms,
      tableName: SEALING_TABLE,
      now,
    }),
  );
  return async (sealed: string) => {
    const read = readSealedValue([{ value: sealed }], "udp");
    assert(!("reason" in read));
    return unseal(read);
  };
}

const UNSEALED = {
  value: Buffer.from(VALUE).toString("base64url"),
  kid: KEY.kid,
};

describe("unsealing", () => {
  it("reads the keys, decrypts the one the value names, and gives the value as base64url", async () => {
    const aws = fakeSealingAws([KEY, OTHER]);

    expect(await unsealer(aws)(await seal(VALUE, KEY))).toEqual(UNSEALED);
    expect(aws.reads().map(({ input }) => input)).toEqual([
      { TableName: SEALING_TABLE, ConsistentRead: true },
    ]);
    // Only the key the value names, as the key it was made as.
    expect(aws.decrypts().map(({ input }) => input)).toEqual([
      {
        CiphertextBlob: new Uint8Array(Buffer.from(KEY.kid)),
        EncryptionContext: { purpose: "flex-sealing", kid: KEY.kid },
      },
    ]);
  });

  it("gives bytes that are no text as base64url with no padding", async () => {
    const aws = fakeSealingAws([KEY]);
    const value = new Uint8Array([251, 255, 0, 62]);

    expect(await unsealer(aws)(await seal(value, KEY))).toEqual({
      value: "-_8APg",
      kid: KEY.kid,
    });
  });

  it("reads the table for every sealed value, and keeps no copy of it", async () => {
    const aws = fakeSealingAws([KEY]);
    const unseal = unsealer(aws);

    for (let request = 0; request < 5; request++) {
      expect(await unseal(await seal(VALUE, KEY))).toEqual(UNSEALED);
    }

    expect(aws.reads()).toHaveLength(5);
  });

  it("calls KMS once for a key, however many values are sealed to it", async () => {
    const aws = fakeSealingAws([KEY, OTHER]);
    const unseal = unsealer(aws);

    for (let request = 0; request < 5; request++) {
      await unseal(await seal(VALUE, KEY));
      await unseal(await seal(VALUE, OTHER));
    }

    expect(aws.reads()).toHaveLength(10);
    expect(
      aws.decrypts().map(({ input }) => input.EncryptionContext?.kid),
    ).toEqual([KEY.kid, OTHER.kid]);
  });

  it("refuses a key the read didn't return, without calling KMS", async () => {
    const aws = fakeSealingAws([OTHER]);

    expect(await unsealer(aws)(await seal(VALUE, KEY))).toEqual({
      reason: "unknown_key",
    });
    expect(aws.reads()).toHaveLength(1);
    expect(aws.decrypts()).toHaveLength(0);
  });

  it("refuses a key that hasn't started, without calling KMS, and unseals with it once it has", async () => {
    const next = sealingKey("20261108T120000Z", {
      activeFrom: NOW_SECONDS + 1,
    });
    const aws = fakeSealingAws([KEY, next]);
    let now = NOW_SECONDS * 1000;
    const unseal = unsealer(aws, () => now);
    const sealed = await seal(VALUE, next);

    expect(await unseal(sealed)).toEqual({
      reason: "key_not_started",
      kid: next.kid,
    });
    expect(aws.decrypts()).toHaveLength(0);

    now += 1000;
    expect(await unseal(sealed)).toEqual({ ...UNSEALED, kid: next.kid });
  });

  it("unseals with a key that has stopped, while the table holds it", async () => {
    const stopped = sealingKey("20261101T120000Z", {
      activeFrom: NOW_SECONDS - 1000,
      activeUntil: NOW_SECONDS - 500,
    });
    const aws = fakeSealingAws([stopped, KEY]);

    expect(await unsealer(aws)(await seal(VALUE, stopped))).toEqual({
      ...UNSEALED,
      kid: stopped.kid,
    });
  });

  it("refuses a revoked key at the next sealed value, though it holds the key", async () => {
    const aws = fakeSealingAws([KEY, OTHER]);
    const unseal = unsealer(aws);
    const sealed = await seal(VALUE, KEY);
    expect(await unseal(sealed)).toEqual(UNSEALED);

    // Revoked: rotation removes it from the table.
    aws.keys = [OTHER];

    expect(await unseal(sealed)).toEqual({ reason: "unknown_key" });
    expect(aws.decrypts()).toHaveLength(1);
  });

  it("drops a key it holds once a read doesn't return it, whichever key was asked for", async () => {
    const aws = fakeSealingAws([KEY, OTHER]);
    const unseal = unsealer(aws);
    const sealed = await seal(VALUE, KEY);
    await unseal(sealed);

    aws.keys = [OTHER];
    await unseal(await seal(VALUE, OTHER));
    // Were the table to hold the ID again, the edge would have nothing left to unseal it with.
    aws.keys = [KEY, OTHER];

    expect(await unseal(sealed)).toEqual(UNSEALED);
    expect(
      aws.decrypts().map(({ input }) => input.EncryptionContext?.kid),
    ).toEqual([KEY.kid, OTHER.kid, KEY.kid]);
  });

  it("fails when the table can't be read, and reads again for the next value", async () => {
    const aws = fakeSealingAws([KEY]);
    const unseal = unsealer(aws);
    const sealed = await seal(VALUE, KEY);

    aws.tableDown = true;
    await expect(unseal(sealed)).rejects.toThrow("unreachable");
    await expect(unseal(sealed)).rejects.toThrow("unreachable");
    aws.tableDown = false;

    expect(await unseal(sealed)).toEqual(UNSEALED);
    expect(aws.reads()).toHaveLength(3);
  });

  it("fails a read that would need a second page", async () => {
    const aws = fakeSealingAws([KEY]);
    aws.lastEvaluatedKey = { keyId: { S: KEY.kid } };

    await expect(unsealer(aws)(await seal(VALUE, KEY))).rejects.toThrow(
      "The keys table was refused: more_than_one_page",
    );
    expect(aws.decrypts()).toHaveLength(0);
  });

  it.each<[string, (key: SealingTestKey) => Record<string, unknown>, string]>([
    [
      "an item that isn't a key",
      () => ({ keyId: { S: "#version" } }),
      "item_without_key_id",
    ],
    [
      "a key with no private key",
      ({ kid }) => ({ keyId: { S: kid }, activeFrom: { N: "0" } }),
      "item_not_a_key",
    ],
    [
      "a key that stops before it starts",
      ({ kid }) => ({
        keyId: { S: kid },
        privateKey: { B: new Uint8Array(Buffer.from(kid)) },
        activeFrom: { N: "10" },
        activeUntil: { N: "5" },
      }),
      "item_not_a_key",
    ],
  ])("fails a read of a table that holds %s", async (_, item, reason) => {
    const aws = fakeSealingAws([KEY]);
    aws.items = [item(KEY)];

    await expect(unsealer(aws)(await seal(VALUE, KEY))).rejects.toThrow(
      `The keys table was refused: ${reason}`,
    );
    expect(aws.decrypts()).toHaveLength(0);
  });

  it("fails when KMS can't decrypt the key, and asks again for the next value", async () => {
    const aws = fakeSealingAws([KEY]);
    const unseal = unsealer(aws);
    const sealed = await seal(VALUE, KEY);

    aws.kmsDown = true;
    await expect(unseal(sealed)).rejects.toThrow("unreachable");
    aws.kmsDown = false;

    expect(await unseal(sealed)).toEqual(UNSEALED);
    expect(aws.decrypts()).toHaveLength(2);
  });

  it("fails when the key KMS returns isn't RSA", async () => {
    const wrong = { ...KEY, ...generateKeyPairSync("ed25519") };
    const aws = fakeSealingAws([wrong]);

    await expect(unsealer(aws)(await seal(VALUE, KEY))).rejects.toThrow(
      "The sealing key is not an RSA key",
    );
  });

  it("refuses a value the key doesn't decrypt, naming the key the read returned", async () => {
    const aws = fakeSealingAws([KEY]);
    const sealed = withPart(await seal(VALUE, KEY), 4, (tag) => {
      tag[0] = (tag[0] ?? 0) ^ 1;
      return tag;
    });

    expect(await unsealer(aws)(sealed)).toEqual({
      reason: "undecryptable",
      kid: KEY.kid,
    });
  });
});
