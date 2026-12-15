// What a pipeline says of the bundle it is about to upload, asks to release, or asks about.

import { isSha256Hex } from "@repo/cloudfront-js-utils/is-sha256-hex";
import type { FunctionUrlEvent } from "@repo/lambda-function";
import { isBundleVersion } from "@repo/utils/is-bundle-version";

import { fieldsOf } from "./body.ts";

/**
 * The most a bundle may weigh: what Lambda allows a function's code to unzip to, which no zip of
 * it usefully exceeds.
 */
export const MAX_BUNDLE_BYTES = 250 * 1024 * 1024;

// A SHA-256 in hex, in lowercase, so one bundle has one key.
export interface Bundle {
  /** The zip's SHA-256, in lowercase hex. */
  readonly sha256: string;
  /** The zip's length in bytes. */
  readonly size: number;
}

/** A bundle a pipeline is about to upload, and the version it names it. */
export interface Upload extends Bundle {
  readonly version: string;
}

// The part of a body that isn't a bundle's description, as a fixed code for the log.
export type BundleFault = "body" | "version" | "sha256" | "size";

// `{ "version": "<major.minor.patch>", "sha256": "<64 hex digits>", "size": <bytes> }`, and
// nothing else: a field the API doesn't know is refused, so a pipeline never believes it said
// something that was ignored.
export function uploadOf(event: FunctionUrlEvent): Upload | BundleFault {
  const fields = fieldsOf(event, UPLOAD_FIELDS);
  if (fields === "body") return fields;

  const version = fields.get("version");
  if (!isVersion(version)) return "version";
  const sha256 = fields.get("sha256");
  if (!isSha256(sha256)) return "sha256";
  const size = fields.get("size");
  if (
    typeof size !== "number" ||
    !Number.isSafeInteger(size) ||
    size < 1 ||
    size > MAX_BUNDLE_BYTES
  ) {
    return "size";
  }
  return { version, sha256, size };
}

/** The bundle a pipeline asks to release, by the version it was uploaded as. */
export interface Release {
  readonly version: string;
}

// `{ "version": "<major.minor.patch>" }`, and nothing else, for the same reason.
export function releaseOf(event: FunctionUrlEvent): Release | BundleFault {
  const fields = fieldsOf(event, RELEASE_FIELDS);
  if (fields === "body") return fields;

  const version = fields.get("version");
  if (!isVersion(version)) return "version";
  return { version };
}

/** A bundle a pipeline asks about, and the version it would release it as. */
export interface Planned {
  readonly version: string;
  readonly sha256: string;
}

// `{ "version": "<major.minor.patch>", "sha256": "<64 hex digits>" }`, and nothing else, for the
// same reason.
export function planOf(event: FunctionUrlEvent): Planned | BundleFault {
  const fields = fieldsOf(event, PLAN_FIELDS);
  if (fields === "body") return fields;

  const version = fields.get("version");
  if (!isVersion(version)) return "version";
  const sha256 = fields.get("sha256");
  if (!isSha256(sha256)) return "sha256";
  return { version, sha256 };
}

const UPLOAD_FIELDS: ReadonlySet<string> = new Set([
  "version",
  "sha256",
  "size",
]);

const RELEASE_FIELDS: ReadonlySet<string> = new Set(["version"]);

const PLAN_FIELDS: ReadonlySet<string> = new Set(["version", "sha256"]);

function isVersion(value: unknown): value is string {
  return typeof value === "string" && isBundleVersion(value);
}

function isSha256(value: unknown): value is string {
  return typeof value === "string" && isSha256Hex(value);
}
