// Asks the platform what a release of a bundle as a version would do, and changes nothing: the
// pipeline API claims no version, signs no upload and queues no release for it. The API answers
// any job of the domain's repository, so the job needs no GitHub environment.
//
// The answer is what the platform's records say now. A release still decides for itself.

import { answerOf, field, refusal, request } from "./api.js";
import { isBundleVersion } from "./rules.js";

/** @import { Options } from "./api.js" */

/**
 * What a release would do:
 *
 * - `release`: the platform would release the version.
 * - `live`: the version is already live.
 * - `held`: the version already names another bundle, so its upload would be refused.
 * - `superseded`: a later version is live, so the release would be refused.
 *
 * @typedef {(typeof OUTCOMES)[number]} Outcome
 */

/** Every outcome the API gives. */
export const OUTCOMES = /** @type {const} */ ([
  "release",
  "live",
  "held",
  "superseded",
]);

/**
 * @typedef {object} PlanAsked
 * @property {string} version
 * @property {string} sha256 The bundle's SHA-256, in lowercase hex.
 */

/**
 * @typedef {object} Plan
 * @property {Outcome} outcome
 * @property {string | undefined} liveVersion The version live in the environment, where the
 *   platform records one.
 */

/**
 * @param {PlanAsked} asked
 * @param {Options} options
 * @returns {Promise<Plan>}
 */
export async function planRelease(asked, options) {
  const response = await request(
    options,
    "plans",
    JSON.stringify({ version: asked.version, sha256: asked.sha256 }),
  );
  if (response.status !== 200) {
    throw new Error(await refusal(response));
  }

  const answer = await answerOf(response);
  if (
    field(answer, "version") !== asked.version ||
    field(answer, "sha256") !== asked.sha256
  ) {
    throw new Error("The pipeline API answered for another bundle");
  }
  // Both go into the step's outputs and its summary, so nothing else is taken.
  const outcome = OUTCOMES.find((known) => known === field(answer, "outcome"));
  if (outcome === undefined) {
    throw new Error("The pipeline API's answer held no outcome");
  }
  const liveVersion = field(answer, "liveVersion");
  if (liveVersion === undefined) return { outcome, liveVersion };
  if (typeof liveVersion !== "string" || !isBundleVersion(liveVersion)) {
    throw new Error("The pipeline API's answer held no live version");
  }
  return { outcome, liveVersion };
}
