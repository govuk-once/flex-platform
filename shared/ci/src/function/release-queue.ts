// Finds an uploaded bundle, and asks the release worker to release it. The API answers at once:
// a first release creates a function in a VPC, which can take minutes, so the worker does it.
//
// The release is recorded in the release table first, which only this function's role may do,
// and the message names it by its key. The worker runs what the table records, so nothing else
// that can reach the worker or the queue can ask for a release.

import { randomBytes } from "node:crypto";

import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  GetObjectTaggingCommand,
  ListObjectVersionsCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import type { ScanStatus } from "@repo/shared-common";
import { isScanStatus, SCAN_STATUS_TAG } from "@repo/shared-common";
import type {
  ReleaseKey,
  ReleaseRequest,
} from "@repo/shared-common/release-request";
import {
  encodeReleaseMessage,
  parseReleaseRequest,
  releaseGroup,
  releaseMessageAttributes,
} from "@repo/shared-common/release-request";
import type {
  ReleaseRecord,
  ReleaseTable,
} from "@repo/shared-common/release-table";
import { createReleaseTable } from "@repo/shared-common/release-table";
import { uuidV7 } from "@repo/utils/uuid-v7";

import { awsClient } from "./aws-client.ts";
import type { CiReleases, CiUploads } from "./types.ts";

/** The version of the object under a key, or `undefined` when there is none. */
export type FindBundle = (key: string) => Promise<string | undefined>;

/**
 * What GuardDuty has tagged a version of a bundle, or `undefined` when it has no such tag, or one
 * with a value GuardDuty doesn't give.
 */
export type FindScan = (
  key: string,
  versionId: string,
) => Promise<ScanStatus | undefined>;

/**
 * Records the release and queues it, and answers its ID. The message carries the request's trace
 * ID, so the worker's lines for the release join the request that asked for it.
 */
export type QueueRelease = (
  request: ReleaseRequest,
  traceId: string,
) => Promise<string>;

/** The release table's record of a release, or `undefined` for none it can read. */
export type FindRelease = (
  key: ReleaseKey,
) => Promise<ReleaseRecord | undefined>;

// Found by listing, never by reading: the bucket lets nothing read a bundle until GuardDuty has
// tagged it clean, and a listing shows an object whatever its tag. So a bundle is found as soon
// as it is uploaded, and the release worker waits for its scan.
export function createBundleFinder(
  uploads: CiUploads,
  s3 = new S3Client(awsClient(uploads.region)),
): FindBundle {
  return async (key) => {
    const { Versions = [] } = await s3.send(
      new ListObjectVersionsCommand({
        Bucket: uploads.bucket,
        ExpectedBucketOwner: uploads.bucketOwner,
        Prefix: key,
        // S3 lists keys in order, and a key comes before every longer key it starts. So the
        // first entry is this key's newest version, if the key has one.
        MaxKeys: 1,
      }),
    );
    // A listing matches by prefix, so the entry may be another key's. The bucket keeps versions,
    // so an object has one. One without isn't a bundle to release.
    return Versions.find(
      (version) => version.Key === key && version.IsLatest === true,
    )?.VersionId;
  };
}

// Read from the object each time, and recorded nowhere: the tag is what the bucket and the release
// worker go by, so the answer is what GuardDuty says of the bundle now. The bucket lets this
// role read a bundle's tags, never the bundle.
export function createScanFinder(
  uploads: CiUploads,
  s3 = new S3Client(awsClient(uploads.region)),
): FindScan {
  return async (key, versionId) => {
    const { TagSet = [] } = await s3.send(
      new GetObjectTaggingCommand({
        Bucket: uploads.bucket,
        ExpectedBucketOwner: uploads.bucketOwner,
        Key: key,
        VersionId: versionId,
      }),
    );
    const value = TagSet.find((tag) => tag.Key === SCAN_STATUS_TAG)?.Value;
    return value !== undefined && isScanStatus(value) ? value : undefined;
  };
}

export interface ReleaseQueueOptions {
  readonly releases: CiReleases;
  readonly region: string;
  /** The time now, in milliseconds, which each release is recorded at. */
  readonly now: () => number;
  /** The random bytes in a release's ID. */
  readonly random?: () => Uint8Array;
  readonly table?: ReleaseTable;
  readonly sqs?: SQSClient;
}

export function createReleaseQueue(options: ReleaseQueueOptions): QueueRelease {
  const { releases, region } = options;
  const random = options.random ?? (() => randomBytes(10));
  const table =
    options.table ??
    createReleaseTable(new DynamoDBClient(awsClient(region)), releases.table);
  const sqs = options.sqs ?? new SQSClient(awsClient(region));

  return async (request, traceId) => {
    // What the worker will read the record back as, so none is recorded that it couldn't read.
    if (parseReleaseRequest(request) === undefined) {
      throw new TypeError("The release isn't one the worker could read");
    }
    const requestedAt = options.now();
    const id = uuidV7(requestedAt, random());
    const key = {
      environment: request.environment,
      domain: request.domain,
      id,
    };

    await table.create(id, request, requestedAt);
    try {
      await sqs.send(
        new SendMessageCommand({
          QueueUrl: releases.queueUrl,
          MessageBody: encodeReleaseMessage(key),
          MessageAttributes: releaseMessageAttributes(traceId),
          MessageGroupId: releaseGroup(request),
          MessageDeduplicationId: id,
        }),
      );
    } catch (error) {
      // So the record doesn't stay queued for a release nothing will run: no message is behind
      // it, so it is final. The pipeline is answered with the queue's error and asks again,
      // whether or not this is recorded.
      await table
        .finish(
          key,
          { status: "refused", step: "queue", reason: "not-queued" },
          options.now(),
          "queued",
        )
        .catch(() => undefined);
      throw error;
    }
    return id;
  };
}
