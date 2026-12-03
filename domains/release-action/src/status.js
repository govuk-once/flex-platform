// Asks the platform how a release went, and waits for it to be live.

import { answerOf, field, refusal, request, Unavailable } from "./api.js";

/** @import { Options } from "./api.js" */

// `queued` and `releasing` are on their way. `released` and `refused` are final. `failed` will be
// tried again by the platform, and `abandoned` was tried as often as it tries.
const STATUSES = /** @type {const} */ ([
  "queued",
  "releasing",
  "released",
  "failed",
  "refused",
  "abandoned",
]);

/** @typedef {(typeof STATUSES)[number]} ReleaseStatus */

/**
 * @typedef {object} ReleaseState
 * @property {ReleaseStatus} status
 * @property {string} [step] For a release that stopped: the step.
 * @property {string} [reason] For a release that stopped: the platform's fixed code for why.
 * @property {string} [functionVersion] For a release that succeeded: the function version `live`
 *   points at.
 * @property {boolean} [moved] For a release that succeeded: `false` when `live` was already at
 *   this version's code.
 */

/**
 * @typedef {object} Waiting
 * @property {number} waitMs How long to wait for the release to be live, in milliseconds.
 * @property {number} intervalMs How long to leave between asking, in milliseconds.
 * @property {() => number} [now] Replaces the clock in tests.
 * @property {(ms: number) => Promise<void>} [sleep]
 */

/** @typedef {Options & Waiting} WaitOptions */

/**
 * How the release is now, as the platform's release table has it.
 *
 * @param {string} releaseId
 * @param {Options} options
 * @returns {Promise<ReleaseState>}
 */
export async function releaseState(releaseId, options) {
  // No body, so no content type and no hash of one.
  const response = await request(options, `releases/${releaseId}`);
  if (response.status === 429 || response.status >= 500) {
    throw new Unavailable(await refusal(response));
  }
  if (response.status !== 200) {
    throw new Error(await refusal(response));
  }

  const answer = await answerOf(response);
  const status = STATUSES.find((known) => known === field(answer, "status"));
  if (field(answer, "releaseId") !== releaseId || status === undefined) {
    throw new Error("The pipeline API's answer is not this release's status");
  }
  const step = code(field(answer, "step"));
  const reason = code(field(answer, "reason"));
  const functionVersion = code(field(answer, "functionVersion"));
  const moved = field(answer, "moved");
  return {
    status,
    ...(step !== undefined && { step }),
    ...(reason !== undefined && { reason }),
    ...(functionVersion !== undefined && { functionVersion }),
    ...(typeof moved === "boolean" && { moved }),
  };
}

/**
 * Asks until the release is live, and answers how it went. Throws when the platform refused it,
 * failed at it or gave it up, and when it isn't live within the wait.
 *
 * @param {string} releaseId
 * @param {WaitOptions} options
 * @returns {Promise<ReleaseState>}
 */
export async function waitForRelease(releaseId, options) {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? pause;
  const deadline = now() + options.waitMs;

  /** @type {ReleaseState | undefined} */
  let last;
  for (;;) {
    try {
      last = await releaseState(releaseId, options);
    } catch (error) {
      // One answer that didn't come is no reason to give up on a release that is under way.
      if (!(error instanceof Unavailable)) throw error;
    }
    if (last?.status === "released") return last;
    if (
      last !== undefined &&
      last.status !== "queued" &&
      last.status !== "releasing"
    ) {
      throw new Error(stopped(last));
    }
    if (now() + options.intervalMs > deadline) {
      throw new Error(overdue(last, options.waitMs));
    }
    // In the loop, since each time of asking waits for the one before it.
    await sleep(options.intervalMs); // NOSONAR
  }
}

/**
 * @param {ReleaseState | undefined} last
 * @param {number} waitMs
 * @returns {string}
 */
function overdue(last, waitMs) {
  const minutes = Math.round(waitMs / 60_000);
  const how =
    last === undefined
      ? "the pipeline API gave no answer"
      : `it is still ${last.status}`;
  return `The release isn't live after ${minutes} minutes: ${how}. It may yet finish`;
}

/**
 * @param {number} ms
 * @returns {Promise<void>}
 */
function pause(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * @param {ReleaseState} state
 * @returns {string}
 */
function stopped(state) {
  const why = [
    state.step === undefined ? "" : `step ${state.step}`,
    state.reason === undefined ? "" : `reason ${state.reason}`,
  ]
    .filter((part) => part !== "")
    .join(", ");
  const detail = why === "" ? "" : ` (${why})`;
  switch (state.status) {
    case "refused":
      return state.reason === "superseded"
        ? `The platform refused the release${detail}: a later version, or a release asked for later, is live`
        : `The platform refused the release${detail}, and won't try it again`;
    case "abandoned":
      return `The platform gave the release up${detail}. Run the pipeline again once the cause is fixed`;
    default:
      // The platform tries a failed release again, but not soon enough for a job to wait for.
      return `The release failed${detail}. The platform will try it again later, and this job doesn't wait for that`;
  }
}

// A step, a reason or a function version is a short code. Anything else isn't printed.
/**
 * @param {unknown} value
 * @returns {string | undefined}
 */
function code(value) {
  return typeof value === "string" && /^[\w.-]{1,64}$/.test(value)
    ? value
    : undefined;
}
