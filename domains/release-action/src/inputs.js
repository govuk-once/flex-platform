// What the workflow gives the action. `action.yml` declares each input and its default, and the
// runner passes each one as an environment variable, `INPUT_<NAME>`, with the default filled in.
// So no default is written here.

import { isBundleVersion, isPlatformName } from "./rules.js";

/** @typedef {Readonly<Record<string, string | undefined>>} Env */

/**
 * @typedef {object} Inputs
 * @property {string} domain
 * @property {string} api
 * @property {string} bundle The bundle's path, from the workspace.
 * @property {string} [version] The version the workflow named, if it named one.
 * @property {number} waitMs
 */

/** The inputs `action.yml` declares, which a test holds it to. */
export const INPUTS = /** @type {const} */ ([
  "domain",
  "api",
  "bundle",
  "version",
  "wait-minutes",
]);

// The address is also the audience of the job's token, which the platform compares as written.
// So it is taken only in the one form the platform writes it: no port, no trailing slash, and
// nothing after the path.
const API_ADDRESS = /^https:\/\/[a-z0-9.-]+(?:\/[\w.~-]+)+$/;

/**
 * @param {Env} env
 * @returns {Inputs}
 */
export function readInputs(env) {
  const domain = input(env, "domain");
  if (!isPlatformName(domain)) {
    throw new Error(
      "`domain` must be the domain's name in the platform's config, such as `example`",
    );
  }
  const api = input(env, "api");
  if (!API_ADDRESS.test(api)) {
    throw new Error(
      "`api` must be the pipeline API's address, such as https://production.flex-shared.once.service.gov.uk/ci",
    );
  }
  const bundle = input(env, "bundle");
  if (bundle === "") {
    throw new Error(
      "`bundle` must be the bundle's path, such as dist/bundle.zip",
    );
  }
  const version = input(env, "version");
  if (version !== "" && !isBundleVersion(version)) {
    throw new Error(
      "`version` must be MAJOR.MINOR.PATCH, such as 1.4.2, and nothing more",
    );
  }
  const wait = input(env, "wait-minutes");
  if (!/^[1-9]\d?$/.test(wait)) {
    throw new Error(
      "`wait-minutes` must be a whole number of minutes, from 1 to 99",
    );
  }
  return {
    domain,
    api,
    bundle,
    ...(version !== "" && { version }),
    waitMs: Number(wait) * 60_000,
  };
}

/**
 * @param {Env} env
 * @param {(typeof INPUTS)[number]} name
 * @returns {string}
 */
function input(env, name) {
  return (env[`INPUT_${name.toUpperCase()}`] ?? "").trim();
}
