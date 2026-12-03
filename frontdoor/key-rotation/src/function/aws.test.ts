import { generateKeyPairSync } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";

import {
  afterEach,
  assert,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { POLICY } from "../../test/policy.ts";
import { awsPorts } from "./aws.ts";
import type { KeyRotationConfig } from "./types.ts";

const CONFIG: KeyRotationConfig = {
  policy: POLICY,
  keyAlias: "alias/frontdoor-sandbox-example",
  privateKeysTable: "frontdoor-sandbox-example-private-keys",
  publicKeysTable: "frontdoor-sandbox-example-public-keys",
};

interface Call {
  readonly target: string;
  readonly region: string;
  readonly body: Record<string, unknown>;
  readonly accessKey: string;
}

// A stand-in for KMS: it answers by the request's target, and records each call with the region
// and access key it was signed for.
let server: Server;
let calls: Call[];

const PUBLIC_KEY = generateKeyPairSync("ed25519").publicKey;

function read(request: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let body = "";
    request.on("data", (chunk: Buffer) => (body += chunk.toString()));
    request.on("end", () => resolve(body));
  });
}

beforeEach(async () => {
  calls = [];
  server = createServer((request, response) => {
    void read(request).then((text) => {
      const authorization = request.headers.authorization ?? "";
      const [, accessKey = "", region = ""] =
        /Credential=([^/]+)\/\d+\/([^/]+)\//.exec(authorization) ?? [];
      const target = String(request.headers["x-amz-target"] ?? "");

      const body = JSON.parse(text) as Record<string, unknown>;
      calls.push({ target, region, body, accessKey });
      response.setHeader("content-type", "application/x-amz-json-1.1");
      if (target === "TrentService.GenerateDataKeyPairWithoutPlaintext") {
        response.end(
          JSON.stringify({
            PublicKey: PUBLIC_KEY.export({
              format: "der",
              type: "spki",
            }).toString("base64"),
            PrivateKeyCiphertextBlob:
              Buffer.from("ciphertext").toString("base64"),
          }),
        );
      } else if (target === "TrentService.ReEncrypt") {
        if (
          body.CiphertextBlob !== Buffer.from("ciphertext").toString("base64")
        ) {
          response.statusCode = 400;
          response.end(
            JSON.stringify({ __type: "InvalidCiphertextException" }),
          );
          return;
        }
        response.end(JSON.stringify({ CiphertextBlob: body.CiphertextBlob }));
      } else {
        response.statusCode = 400;
        response.end(JSON.stringify({ __type: "UnknownOperation" }));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  // A string only for a pipe or socket path, and null before it listens.
  assert(typeof address === "object" && address !== null);
  const { port } = address;
  vi.stubEnv("AWS_ENDPOINT_URL", `http://127.0.0.1:${String(port)}`);
  vi.stubEnv("AWS_ACCESS_KEY_ID", "SYNTHETIC_ROTATION");
  vi.stubEnv("AWS_SECRET_ACCESS_KEY", "SYNTHETIC_SECRET");
  vi.stubEnv("AWS_SESSION_TOKEN", "SYNTHETIC_TOKEN");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await new Promise((resolve) => server.close(resolve));
});

describe("awsPorts", () => {
  it("makes an Ed25519 key pair, bound to its purpose and ID", async () => {
    const key = await awsPorts(CONFIG, "eu-west-2").generate(
      "20261106T120000Z",
    );

    expect(Buffer.from(key.publicKey)).toEqual(
      PUBLIC_KEY.export({ format: "der", type: "spki" }),
    );
    expect(Buffer.from(key.privateKey).toString()).toBe("ciphertext");
    expect(calls).toEqual([
      expect.objectContaining({
        target: "TrentService.GenerateDataKeyPairWithoutPlaintext",
        region: "eu-west-2",
        body: {
          KeyId: "alias/frontdoor-sandbox-example",
          KeyPairSpec: "ECC_NIST_EDWARDS25519",
          EncryptionContext: {
            purpose: "example-purpose",
            kid: "20261106T120000Z",
          },
        },
      }),
    ]);
  });

  it("makes the key pair its policy names, bound to that policy's purpose", async () => {
    const config: KeyRotationConfig = {
      ...CONFIG,
      policy: {
        ...POLICY,
        keyPairSpec: "RSA_4096",
        purpose: "another-purpose",
      },
    };
    await awsPorts(config, "eu-west-2").generate("20261106T120000Z");

    expect(calls).toEqual([
      expect.objectContaining({
        target: "TrentService.GenerateDataKeyPairWithoutPlaintext",
        body: {
          KeyId: "alias/frontdoor-sandbox-example",
          KeyPairSpec: "RSA_4096",
          EncryptionContext: {
            purpose: "another-purpose",
            kid: "20261106T120000Z",
          },
        },
      }),
    ]);
  });

  it("has KMS decrypt a key by encrypting it again, under the same key and context", async () => {
    const ports = awsPorts(CONFIG, "eu-west-2");
    const context = { purpose: "example-purpose", kid: "20261106T120000Z" };
    await ports.check({
      keyId: "20261106T120000Z",
      privateKey: new Uint8Array(Buffer.from("ciphertext")),
    });

    expect(calls).toEqual([
      expect.objectContaining({
        target: "TrentService.ReEncrypt",
        region: "eu-west-2",
        body: {
          CiphertextBlob: Buffer.from("ciphertext").toString("base64"),
          SourceKeyId: "alias/frontdoor-sandbox-example",
          SourceEncryptionContext: context,
          DestinationKeyId: "alias/frontdoor-sandbox-example",
          DestinationEncryptionContext: context,
        },
      }),
    ]);
  });

  it("fails the check of a key KMS can't decrypt, by AWS's name for it", async () => {
    const ports = awsPorts(CONFIG, "eu-west-2");
    await expect(
      ports.check({
        keyId: "20261106T120000Z",
        privateKey: new Uint8Array(Buffer.from("damaged")),
      }),
    ).rejects.toMatchObject({ name: "InvalidCiphertextException" });
  });
});
