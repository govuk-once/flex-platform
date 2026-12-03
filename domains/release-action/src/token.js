// The job's token: GitHub's word for which repository and GitHub environment the job runs in,
// made out to the pipeline API's address and good nowhere else. A token lasts minutes, and a
// release can take longer. So a token is used again until it is about to expire, and only then
// is GitHub asked for another.

import { answerOf, API_TIMEOUT_MS, field, Unavailable } from "./api.js";
import { isPlatformName } from "./rules.js";

/**
 * What it takes to ask GitHub for the job's token.
 *
 * @typedef {object} TokenRequest
 * @property {string} api The pipeline API's address, which is the token's audience.
 * @property {string} tokenRequestUrl Where GitHub issues the job's token. A job with
 *   `id-token: write` has it.
 * @property {string} tokenRequestToken What to ask GitHub with.
 * @property {(value: string) => void} [secret] Told each token as it is issued, so the runner
 *   keeps it out of the job's log.
 * @property {typeof fetch} [fetch] Replaces the network in tests.
 * @property {() => number} [now] Replaces the clock in tests.
 */

// A token isn't used again this close to its expiry: a request has `API_TIMEOUT_MS` to be
// answered, and the API's clock is not the runner's.
const MARGIN_MS = 60_000;

/**
 * Where the job's tokens come from. The function it answers gives the token GitHub last issued,
 * until that token is about to expire, and asks GitHub for another after that.
 *
 * @param {TokenRequest} request
 * @returns {() => Promise<string>}
 */
export function jobTokens(request) {
  const now = request.now ?? Date.now;
  /** @type {{ readonly token: string, readonly until: number } | undefined} */
  let held;
  return async () => {
    if (held !== undefined && now() < held.until) return held.token;
    const token = await issued(request);
    held = { token, until: expiryOf(token) - MARGIN_MS };
    return token;
  };
}

/**
 * The GitHub environment the job runs in, which names the platform's environment to release to.
 * It is read from the job's own token, so it is the one the pipeline API will see. The token is
 * GitHub's answer to this job, so nothing verifies it here: the API does.
 *
 * @param {() => Promise<string>} token
 * @returns {Promise<string>}
 */
export async function jobEnvironment(token) {
  const claims = claimsOf(await token());
  if (claims === undefined) {
    throw new Error("GitHub's token could not be read");
  }
  const environment = field(claims, "environment");
  if (environment === undefined) {
    throw new Error(
      "The job runs in no GitHub environment. Give the job an `environment` named for the platform's, such as `environment: development`",
    );
  }
  if (typeof environment !== "string" || !isPlatformName(environment)) {
    throw new Error(
      "The job's GitHub environment isn't named for one of the platform's, such as `development`",
    );
  }
  return environment;
}

/**
 * @param {TokenRequest} request
 * @returns {Promise<string>}
 */
async function issued(request) {
  const send = request.fetch ?? fetch;
  const url = new URL(request.tokenRequestUrl);
  url.searchParams.set("audience", request.api);
  /** @type {Response} */
  let response;
  try {
    response = await send(url, {
      headers: { authorization: `Bearer ${request.tokenRequestToken}` },
      redirect: "error",
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
  } catch {
    throw new Unavailable("GitHub could not be reached for the job's token");
  }
  if (!response.ok) {
    throw new Error(`GitHub issued no token: ${response.status}`);
  }
  const token = field(await answerOf(response), "value");
  if (typeof token !== "string" || token === "") {
    throw new Error("GitHub's answer held no token");
  }
  request.secret?.(token);
  return token;
}

// When the token expires, in milliseconds. A token that doesn't say is never used again.
/**
 * @param {string} token
 * @returns {number}
 */
function expiryOf(token) {
  const expires = field(claimsOf(token), "exp");
  return typeof expires === "number" && Number.isFinite(expires)
    ? expires * 1000
    : 0;
}

/**
 * What the token says, or `undefined` for a token that can't be read.
 *
 * @param {string} token
 * @returns {unknown}
 */
function claimsOf(token) {
  try {
    /** @type {unknown} */
    const claims = JSON.parse(
      Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"),
    );
    return claims;
  } catch {
    return undefined;
  }
}
