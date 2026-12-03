// Uploads a bundle through the platform's pipeline API, in two requests:
//
// 1. The API, with the job's token and the bundle's version, hash and size. It answers that it
//    holds the bundle already, or with one request this job may make of S3.
// 2. S3, with the bundle, unless the platform holds it.
//
// Uploading the same version and bundle again is no failure: there is nothing to do, and the
// answer says so. A version names one bundle for good, so the API refuses other bytes under it.
//
// The job holds no AWS credentials. Neither the token nor the address S3 is sent the bundle at
// is ever printed: each lets its holder upload as this repository until it expires.

import { answerOf, field, refusal, request, sha256Hex } from "./api.js";

/** @import { Options } from "./api.js" */

/**
 * @typedef {object} Uploaded
 * @property {string} key Where the platform keeps the bundle.
 * @property {string} version The version the bundle was uploaded as, which a release names it by.
 * @property {string} sha256 The bundle's SHA-256, in lowercase hex.
 * @property {"uploaded" | "already-there"} outcome `already-there` when the platform holds this
 *   very bundle from an earlier upload.
 */

/**
 * @typedef {object} SignedUpload
 * @property {string} url
 * @property {Record<string, string>} headers
 */

const UPLOAD_TIMEOUT_MS = 240_000;

/**
 * @param {Buffer} bundle
 * @param {string} version
 * @param {Options} options
 * @returns {Promise<Uploaded>}
 */
export async function uploadBundle(bundle, version, options) {
  const send = options.fetch ?? fetch;
  const sha256 = sha256Hex(bundle);
  const key = `${options.domain}/bundle/${sha256}.zip`;
  const upload = await askWhereToUpload(options, {
    version,
    sha256,
    size: bundle.length,
  });
  // The platform holds these bytes already, from an earlier run of this version or under another
  // version with the same code, so there is nothing to send.
  if (upload === "present") {
    return { key, version, sha256, outcome: "already-there" };
  }

  /** @type {RequestInit} */
  const put = {
    method: "PUT",
    headers: upload.headers,
    body: new Uint8Array(bundle),
    redirect: "error",
    signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
  };
  /** @type {Response} */
  let response;
  try {
    // The address is the API's answer by design: the one request it signed for this bundle. It
    // is sent the bundle and the headers signed with it, and never the job's token.
    response = await send(upload.url, put); // NOSONAR
  } catch {
    // Nothing of the error: a failed request's can hold its address.
    throw new Error("The bundle could not be sent to S3");
  }
  if (response.ok) return { key, version, sha256, outcome: "uploaded" };
  // S3 was told to write only where there is no object. The key is the bundle's hash, so what
  // is there is this bundle.
  if (response.status === 412) {
    return { key, version, sha256, outcome: "already-there" };
  }
  // S3's answer can repeat what was signed, so only its error code is passed on.
  const code = /<Code>([A-Za-z0-9]+)<\/Code>/.exec(await response.text())?.[1];
  const refused = `S3 refused the bundle: ${response.status}`;
  throw new Error(code === undefined ? refused : `${refused} ${code}`);
}

/**
 * @param {Options} options
 * @param {{ readonly version: string, readonly sha256: string, readonly size: number }} description
 * @returns {Promise<SignedUpload | "present">}
 */
async function askWhereToUpload(options, description) {
  const response = await request(
    options,
    "uploads",
    JSON.stringify(description),
  );
  if (!response.ok) {
    throw new Error(await refusal(response));
  }

  const answer = await answerOf(response);
  if (field(answer, "uploaded") === true) {
    if (
      field(answer, "version") !== description.version ||
      field(answer, "sha256") !== description.sha256
    ) {
      throw new Error("The pipeline API answered for another bundle");
    }
    return "present";
  }
  const url = field(answer, "url");
  const headers = field(answer, "headers");
  if (
    field(answer, "method") !== "PUT" ||
    typeof url !== "string" ||
    !url.startsWith("https://") ||
    !isStrings(headers)
  ) {
    throw new Error("The pipeline API's answer is not an upload to make");
  }
  return { url, headers };
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, string>}
 */
function isStrings(value) {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.values(value).every((entry) => typeof entry === "string")
  );
}
