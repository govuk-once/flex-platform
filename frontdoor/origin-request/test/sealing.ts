// Sealing keys and sealed values for tests. A well-known library seals them, as an external system
// would, and decrypts them, to show a value the edge refuses is one the library refuses too.

import {
  constants,
  createCipheriv,
  generateKeyPairSync,
  type KeyObject,
  publicEncrypt,
  randomBytes,
} from "node:crypto";

import { type DynamoDBClient, ScanCommand } from "@aws-sdk/client-dynamodb";
import { DecryptCommand, type KMSClient } from "@aws-sdk/client-kms";
import { privateKeyItem } from "@repo/key-tables/private-keys-table";
import { compactDecrypt, CompactEncrypt } from "jose";
import { vi } from "vitest";

export const SEALING_TABLE = "frontdoor-sandbox-sealing-private-keys";

export interface SealingTestKey {
  readonly kid: string;
  readonly privateKey: KeyObject;
  readonly publicKey: KeyObject;
  readonly activeFrom: number;
  readonly activeUntil?: number;
}

// A sealing key is RSA 4096. A test that isn't about the key's size makes a smaller one, which is
// much quicker to make.
export function sealingKey(
  kid: string,
  times: { activeFrom?: number; activeUntil?: number } = {},
  modulusLength = 2048,
): SealingTestKey {
  return {
    kid,
    activeFrom: times.activeFrom ?? 0,
    ...(times.activeUntil !== undefined && { activeUntil: times.activeUntil }),
    ...generateKeyPairSync("rsa", { modulusLength }),
  };
}

export function bytesOf(value: string | Uint8Array): Uint8Array {
  return typeof value === "string" ? new Uint8Array(Buffer.from(value)) : value;
}

/**
 * Seals `value` to `key` with the library, for the domain `udp`. `header` is laid over the
 * protected header, and a member set to undefined is left out.
 */
export function seal(
  value: string | Uint8Array,
  key: SealingTestKey,
  header: Record<string, unknown> = {},
): Promise<string> {
  const protectedHeader = Object.fromEntries(
    Object.entries({
      alg: "RSA-OAEP-256",
      enc: "A256GCM",
      kid: key.kid,
      domain: "udp",
      ...header,
    }).filter(([, member]) => member !== undefined),
  );
  return new CompactEncrypt(bytesOf(value))
    .setProtectedHeader(
      protectedHeader as Parameters<CompactEncrypt["setProtectedHeader"]>[0],
    )
    .encrypt(key.publicKey);
}

/** What the library decrypts a sealed value to, held to the platform's two algorithms. */
export async function libraryUnseals(
  sealed: string,
  key: SealingTestKey,
): Promise<Uint8Array> {
  const { plaintext } = await compactDecrypt(sealed, key.privateKey, {
    keyManagementAlgorithms: ["RSA-OAEP-256"],
    contentEncryptionAlgorithms: ["A256GCM"],
  });
  return plaintext;
}

/** A sealed value with one part replaced: 0 is the protected header, 4 the tag. */
export function withPart(
  sealed: string,
  index: number,
  change: (part: Buffer) => Uint8Array | string,
): string {
  const parts = sealed.split(".");
  const changed = change(Buffer.from(parts[index] ?? "", "base64url"));
  parts[index] =
    typeof changed === "string"
      ? changed
      : Buffer.from(changed).toString("base64url");
  return parts.join(".");
}

/** A sealed value whose protected header is `header` exactly, which nothing was sealed under. */
export function withHeader(sealed: string, header: unknown): string {
  return withPart(sealed, 0, () =>
    typeof header === "string" ? Buffer.from(header) : jsonBytes(header),
  );
}

function jsonBytes(value: unknown): Uint8Array {
  return new Uint8Array(Buffer.from(JSON.stringify(value)));
}

/**
 * Seals a value with Node's crypto, under the platform's own protected header whatever is used
 * to seal it: the hash RSA-OAEP uses, the content key's length, and the tag's.
 */
export function sealByHand(
  value: string | Uint8Array,
  key: SealingTestKey,
  how: {
    oaepHash?: "sha1" | "sha256";
    contentKeyBytes?: 16 | 32;
    tagBytes?: number;
  } = {},
): string {
  const contentKey = randomBytes(how.contentKeyBytes ?? 32);
  const iv = randomBytes(12);
  const protectedHeader = Buffer.from(
    JSON.stringify({
      alg: "RSA-OAEP-256",
      enc: "A256GCM",
      kid: key.kid,
      domain: "udp",
    }),
  ).toString("base64url");
  const cipher = createCipheriv(
    contentKey.length === 16 ? "aes-128-gcm" : "aes-256-gcm",
    contentKey,
    iv,
    { authTagLength: how.tagBytes ?? 16 },
  );
  cipher.setAAD(Buffer.from(protectedHeader, "ascii"));
  const ciphertext = Buffer.concat([
    cipher.update(bytesOf(value)),
    cipher.final(),
  ]);
  const encryptedKey = publicEncrypt(
    {
      key: key.publicKey,
      padding: constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: how.oaepHash ?? "sha256",
    },
    contentKey,
  );
  return [
    protectedHeader,
    encryptedKey.toString("base64url"),
    iv.toString("base64url"),
    ciphertext.toString("base64url"),
    cipher.getAuthTag().toString("base64url"),
  ].join(".");
}

// The item key rotation writes for a key, with its writer, its private key "encrypted" as its kid.
function itemOf({ kid, activeFrom, activeUntil }: SealingTestKey) {
  return privateKeyItem({
    keyId: kid,
    privateKey: new Uint8Array(Buffer.from(kid)),
    activeFrom,
    ...(activeUntil !== undefined && { activeUntil }),
  });
}

export interface FakeSealingAws {
  /** The keys the table holds, which a test changes between requests. */
  keys: readonly SealingTestKey[];
  /** While true, the table can't be read. */
  tableDown: boolean;
  /** While true, KMS doesn't answer. */
  kmsDown: boolean;
  /** The table's items, in place of the keys'. */
  items?: Record<string, unknown>[];
  /** Set to have the table answer with a first page of more. */
  lastEvaluatedKey?: Record<string, unknown>;
  readonly dynamodb: Pick<DynamoDBClient, "send">;
  readonly kms: Pick<KMSClient, "send">;
  readonly reads: () => ScanCommand[];
  readonly decrypts: () => DecryptCommand[];
}

// DynamoDB and KMS in the signing region: the table holds the sealing keys, and KMS decrypts one
// only with the context key rotation made it with.
export function fakeSealingAws(
  keys: readonly SealingTestKey[],
): FakeSealingAws {
  const calls: unknown[] = [];
  const send = vi.fn(
    (command: unknown, sendOptions?: { abortSignal?: unknown }) => {
      calls.push(command);
      if (!(sendOptions?.abortSignal instanceof AbortSignal)) {
        return Promise.reject(new Error("a call with no time limit"));
      }
      if (command instanceof ScanCommand) {
        if (aws.tableDown) return Promise.reject(new Error("unreachable"));
        return Promise.resolve({
          Items: aws.items ?? aws.keys.map(itemOf),
          ...(aws.lastEvaluatedKey !== undefined && {
            LastEvaluatedKey: aws.lastEvaluatedKey,
          }),
        });
      }
      if (!(command instanceof DecryptCommand)) {
        return Promise.reject(new Error("unexpected command"));
      }
      if (aws.kmsDown) return Promise.reject(new Error("unreachable"));
      const { CiphertextBlob, EncryptionContext } = command.input;
      const key = aws.keys.find(
        ({ kid }) => Buffer.from(CiphertextBlob ?? []).toString() === kid,
      );
      if (
        key === undefined ||
        EncryptionContext?.purpose !== "flex-sealing" ||
        EncryptionContext.kid !== key.kid
      ) {
        return Promise.reject(new Error("InvalidCiphertextException"));
      }
      return Promise.resolve({
        Plaintext: new Uint8Array(
          key.privateKey.export({ format: "der", type: "pkcs8" }),
        ),
      });
    },
  );
  // Each client's `send` is overloaded for every command; the loader sends two of them.
  const client = { send } as unknown as Pick<DynamoDBClient, "send"> &
    Pick<KMSClient, "send">;
  const aws: FakeSealingAws = {
    keys,
    tableDown: false,
    kmsDown: false,
    dynamodb: client,
    kms: client,
    reads: () => calls.filter((command) => command instanceof ScanCommand),
    decrypts: () =>
      calls.filter((command) => command instanceof DecryptCommand),
  };
  return aws;
}
