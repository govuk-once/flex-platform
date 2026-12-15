// What every request to the platform's pipeline API shares: how the job is described, how a
// request is sent, and how an answer is read.

import { createHash } from "node:crypto";

import { CI_TOKEN_HEADER, CORRELATION_ID_HEADER } from "./rules.js";

export const API_TIMEOUT_MS = 30_000;

/** The answer didn't come, or wasn't the API's. Asking again may get one. */
export class Unavailable extends Error {}

/**
 * What it takes to ask the pipeline API about a domain in an environment.
 *
 * @typedef {object} Options
 * @property {string} api The pipeline API's address, `https://<the stage's shared zone>/ci`.
 * @property {string} environment The platform's environment. A release's is the one the job's
 *   GitHub environment is named for. A plan's is the one the workflow asks about.
 * @property {string} domain
 * @property {() => Promise<string>} token Answers the job's token. See `jobTokens`.
 * @property {typeof fetch} [fetch] Replaces the network in tests.
 */

/**
 * Sends one request to the API: a `POST` of the body, or a `GET` when there is none.
 *
 * @param {Options} options
 * @param {string} resource The path under the domain, such as `uploads`.
 * @param {string} [body]
 * @returns {Promise<Response>}
 */
export async function request(options, resource, body) {
  const send = options.fetch ?? fetch;
  const token = await options.token();
  const address = `${options.api}/environments/${options.environment}/domains/${options.domain}/${resource}`;
  /** @type {RequestInit} */
  const asked = {
    ...(body !== undefined && { method: "POST", body }),
    headers: {
      [CI_TOKEN_HEADER]: token,
      ...(body !== undefined && {
        "content-type": "application/json",
        // CloudFront can't hash a body, so it signs the hash it is given.
        "x-amz-content-sha256": sha256Hex(body),
      }),
    },
    // A redirect would carry the token to wherever it pointed.
    redirect: "error",
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
  };
  try {
    // The address is the workflow's, each part held to its rule. The one part an answer gives, a
    // release's ID, is held to a UUID before it is asked about.
    return await send(address, asked); // NOSONAR
  } catch {
    // Nothing of the error: a failed request's can hold its address.
    throw new Unavailable("The pipeline API could not be reached");
  }
}

/**
 * The API's own words for why, and its ID for the request, which finds the platform's logs of it.
 *
 * @param {Response} response
 * @returns {Promise<string>}
 */
export async function refusal(response) {
  // An answer that isn't JSON isn't the API's: it is CloudFront's, or the web ACL's.
  const message = line(field(await answerOf(response), "message"));
  const trace = line(response.headers.get(CORRELATION_ID_HEADER));
  return [
    `The pipeline API answered ${response.status}`,
    message === undefined ? "" : `: ${message}`,
    trace === undefined ? "" : ` (request ${trace})`,
  ].join("");
}

/**
 * A response's body as JSON, or `undefined` when it isn't JSON. The parser's own error can quote
 * the body, so it is never passed on.
 *
 * @param {Response} response
 * @returns {Promise<unknown>}
 */
export async function answerOf(response) {
  try {
    /** @type {unknown} */
    const answer = await response.json();
    return answer;
  } catch {
    return undefined;
  }
}

/**
 * A field the value holds itself, never one it inherits.
 *
 * @param {unknown} value
 * @param {string} name
 * @returns {unknown}
 */
export function field(value, name) {
  if (typeof value !== "object" || value === null) return undefined;
  return Object.hasOwn(value, name)
    ? /** @type {Record<string, unknown>} */ (value)[name]
    : undefined;
}

/**
 * @param {Buffer | string} value
 * @returns {string}
 */
export function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

// The runner reads a step's output for commands, a line at a time. So what an answer says is
// printed only as one short line of visible ASCII.
/**
 * @param {unknown} value
 * @returns {string | undefined}
 */
function line(value) {
  return typeof value === "string" && /^[\x20-\x7e]{1,200}$/.test(value)
    ? value
    : undefined;
}
