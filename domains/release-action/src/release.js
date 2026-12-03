// Asks the platform to release a version it holds. The pipeline API queues the release and
// answers at once with the release's ID. The platform's release worker then creates or updates
// the domain's function, publishes a version and points `live` at it. `status.js` asks how that
// went.

import { answerOf, field, refusal, request } from "./api.js";
import { isReleaseId } from "./rules.js";

/** @import { Options } from "./api.js" */

/**
 * @typedef {object} ReleaseAsked
 * @property {string} version
 * @property {string} sha256 The SHA-256 of the bundle uploaded as that version, in lowercase hex.
 */

/**
 * Answers the ID of the release the platform queued.
 *
 * @param {ReleaseAsked} asked
 * @param {Options} options
 * @returns {Promise<string>}
 */
export async function releaseBundle(asked, options) {
  const response = await request(
    options,
    "releases",
    JSON.stringify({ version: asked.version }),
  );
  if (response.status !== 202) {
    throw new Error(await refusal(response));
  }

  const answer = await answerOf(response);
  // The version names the bundle the platform recorded for it, which must be the one just built.
  if (
    field(answer, "version") !== asked.version ||
    field(answer, "sha256") !== asked.sha256
  ) {
    throw new Error("The pipeline API queued the release of another bundle");
  }
  // The ID goes into the address `status.js` asks at, so nothing else is taken.
  const releaseId = field(answer, "releaseId");
  if (typeof releaseId !== "string" || !isReleaseId(releaseId)) {
    throw new Error("The pipeline API's answer held no release ID");
  }
  return releaseId;
}
