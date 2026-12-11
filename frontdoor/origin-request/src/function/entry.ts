// What Lambda@Edge runs. Only the build bundles this module: it replaces ORIGIN_REQUEST_CONFIG
// with an environment's config, because Lambda@Edge has no environment variables of its own.
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { KMSClient } from "@aws-sdk/client-kms";
import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { SIGNING_KEY_REGION } from "@repo/frontdoor-shared";
import { credentialsFromEnvironment } from "@repo/lambda-function";

import {
  createCallerTokenSigner,
  createSigningKeyLoader,
} from "./caller-token.ts";
import { createOriginRequestHandler } from "./origin-request.ts";
import { createPushIdDeriver } from "./push-id.ts";
import { createRequestSigner } from "./sign.ts";
import { createTokenVerifier } from "./token.ts";
import type { OriginRequestConfig } from "./types.ts";
import { createSealingKeyLoader, createUnsealer } from "./unseal.ts";

declare const ORIGIN_REQUEST_CONFIG: OriginRequestConfig;

// One attempt per call. The caller token's loaders wait before reading again, and keep what they
// have meanwhile, and the next sealed request reads the sealing keys again. So a retry here would
// only spend the request's time.
const SIGNING_REGION_CLIENT = {
  region: SIGNING_KEY_REGION,
  credentials: () => Promise.resolve(credentialsFromEnvironment()),
  maxAttempts: 1,
};
const dynamodb = new DynamoDBClient(SIGNING_REGION_CLIENT);
const kms = new KMSClient(SIGNING_REGION_CLIENT);

export const handler = createOriginRequestHandler({
  verifyToken: createTokenVerifier(ORIGIN_REQUEST_CONFIG.issuers),
  routes: new Map(Object.entries(ORIGIN_REQUEST_CONFIG.routes)),
  mockGateways: ORIGIN_REQUEST_CONFIG.mockGateways,
  sign: createRequestSigner(credentialsFromEnvironment),
  signCallerToken: createCallerTokenSigner({
    audience: ORIGIN_REQUEST_CONFIG.callerTokenAudience,
    loadKey: createSigningKeyLoader({
      dynamodb,
      kms,
      tableName: ORIGIN_REQUEST_CONFIG.privateKeysTable,
    }),
    derivePushId: createPushIdDeriver({
      secrets: new SecretsManagerClient(SIGNING_REGION_CLIENT),
      secretId: ORIGIN_REQUEST_CONFIG.pushIdSecret,
    }),
  }),
  unseal: createUnsealer(
    createSealingKeyLoader({
      dynamodb,
      kms,
      tableName: ORIGIN_REQUEST_CONFIG.sealingPrivateKeysTable,
    }),
  ),
  now: () => Date.now(),
});
