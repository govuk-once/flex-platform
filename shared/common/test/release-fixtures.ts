// The release the shared account's tests are about: what the pipeline API records and queues, and
// the workers read. Each package's tests use the same one, so a record one writes is a record the
// next reads.

import { uuidV7 } from "@repo/utils/uuid-v7";

import {
  encodeReleaseMessage,
  type ReleaseKey,
} from "../src/release-request.ts";
import type { ReleaseRecord } from "../src/release-table.ts";

export const SHA256 =
  "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";

export const VERSION_ID = "3HL4kqtJlcpXroDTDmJ.rmSpXd3dIbrHY";

export const COMMIT = "0123456789abcdef0123456789abcdef01234567";

/** The version of the domain's code the release in these tests is for. */
export const VERSION = "1.4.2";

/** When the release in these tests was asked for, in milliseconds. */
export const REQUESTED_AT = 1_800_000_000_000;

/** A release ID made `offsetMs` after the release in these tests was asked for. */
export function releaseIdAt(offsetMs = 0, fill = 1): string {
  return uuidV7(REQUESTED_AT + offsetMs, new Uint8Array(10).fill(fill));
}

export const RELEASE_ID = releaseIdAt();

export const REQUEST = {
  environment: "development",
  domain: "example",
  version: VERSION,
  sha256: SHA256,
  versionId: VERSION_ID,
  runId: "12345678901",
  commit: COMMIT,
};

/** The record the API makes of the release in these tests, as the table holds it. */
export function queuedRecord(
  changes: Partial<ReleaseRecord> = {},
): ReleaseRecord {
  return {
    ...REQUEST,
    id: RELEASE_ID,
    status: "queued",
    requestedAt: REQUESTED_AT,
    updatedAt: REQUESTED_AT,
    attempts: 0,
    ...changes,
  };
}

/** The queue's message for a release. */
export function messageFor(record: ReleaseKey = queuedRecord()): string {
  return encodeReleaseMessage(record);
}
