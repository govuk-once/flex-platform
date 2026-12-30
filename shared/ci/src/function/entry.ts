// What Lambda runs. Only the build bundles this module: it replaces CI_CONFIG with a stage's
// config.
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { credentialsFromEnvironment } from "@repo/lambda-function";
import {
  createLiveVersionFinder,
  createReleaseTable,
} from "@repo/shared-common/release-table";

import { createArtefactFinder, createVersionClaim } from "./artefacts.ts";
import { createAuthoriser, createPublishCheck } from "./authorise.ts";
import { awsClient } from "./aws-client.ts";
import { createCiHandler } from "./handler.ts";
import {
  createBundleFinder,
  createReleaseQueue,
  createScanFinder,
} from "./release-queue.ts";
import { createUploadSigner } from "./sign-upload.ts";
import { createTestingLookup, createTestUserMaker } from "./test-users.ts";
import { createTokenVerifier } from "./token.ts";
import type { CiConfig } from "./types.ts";

declare const CI_CONFIG: CiConfig;

const dynamo = new DynamoDBClient(awsClient(CI_CONFIG.uploads.region));
const releases = createReleaseTable(dynamo, CI_CONFIG.releases.table);

export const handler = createCiHandler({
  verifyToken: createTokenVerifier(CI_CONFIG),
  authorise: createAuthoriser(CI_CONFIG),
  publishes: createPublishCheck(CI_CONFIG),
  claimVersion: createVersionClaim({
    uploads: CI_CONFIG.uploads,
    now: () => Date.now(),
  }),
  findArtefact: createArtefactFinder({ uploads: CI_CONFIG.uploads }),
  signUpload: createUploadSigner({
    uploads: CI_CONFIG.uploads,
    credentials: credentialsFromEnvironment,
    now: () => Date.now(),
  }),
  findBundle: createBundleFinder(CI_CONFIG.uploads),
  queueRelease: createReleaseQueue({
    releases: CI_CONFIG.releases,
    region: CI_CONFIG.uploads.region,
    now: () => Date.now(),
    table: releases,
  }),
  findRelease: (key) => releases.get(key),
  findScan: createScanFinder(CI_CONFIG.uploads),
  findLiveVersion: createLiveVersionFinder(dynamo, CI_CONFIG.releases.table),
  testing: createTestingLookup(CI_CONFIG),
  // The stage's test user pool is in the shared account's region, as the function is.
  createTestUsers: createTestUserMaker({ region: CI_CONFIG.uploads.region }),
  now: () => Date.now(),
});
