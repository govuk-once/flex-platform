// What the workflow gives each action. An action's `action.yml` declares each input and its
// default, and the runner passes each one as an environment variable, `INPUT_<NAME>`, with the
// default filled in. So no default is written here.

import { isPlatformName } from "./rules.js";

/** @typedef {Readonly<Record<string, string | undefined>>} Env */

/**
 * @typedef {object} Inputs
 * @property {string} domain
 * @property {string} api
 * @property {string} bundle The bundle's path, from the workspace.
 * @property {number} waitMs
 */

/** The inputs `action.yml` declares, which a test holds it to. */
export const INPUTS = /** @type {const} */ ([
  "domain",
  "api",
  "bundle",
  "wait-minutes",
]);

// The address is also the audience of the job's token, which the platform compares as written.
// So it is taken only in the one form the platform writes it: no port, no trailing slash, and
// nothing after the path.
const API_ADDRESS = /^https:\/\/[a-z0-9.-]+(?:\/[\w.~-]+)+$/;

/**
 * What the workflow gives the plan action, which `plan/action.yml` declares.
 *
 * @typedef {object} PlanInputs
 * @property {string} domain
 * @property {string} environment The platform's environment to ask about. The job's token names
 *   none, since the job runs in no GitHub environment.
 * @property {string} api
 * @property {string} bundle The bundle's path, from the workspace.
 */

/** The inputs `plan/action.yml` declares, which a test holds it to. */
export const PLAN_INPUTS = /** @type {const} */ ([
  "domain",
  "environment",
  "api",
  "bundle",
]);

/**
 * @param {Env} env
 * @returns {Inputs}
 */
export function readInputs(env) {
  const shared = bundleInputs(env);
  const wait = input(env, "wait-minutes");
  if (!/^[1-9]\d?$/.test(wait)) {
    throw new Error(
      "`wait-minutes` must be a whole number of minutes, from 1 to 99",
    );
  }
  return { ...shared, waitMs: Number(wait) * 60_000 };
}

/**
 * @param {Env} env
 * @returns {PlanInputs}
 */
export function readPlanInputs(env) {
  const shared = bundleInputs(env);
  const environment = input(env, "environment");
  if (!isPlatformName(environment)) {
    throw new Error(
      "`environment` must be the platform's environment to ask about, such as `development`",
    );
  }
  return { ...shared, environment };
}

// What both actions take: the domain, the API and the bundle.
/**
 * @param {Env} env
 * @returns {{ readonly domain: string, readonly api: string, readonly bundle: string }}
 */
function bundleInputs(env) {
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
  return { domain, api, bundle };
}

/**
 * @param {Env} env
 * @param {(typeof INPUTS)[number] | (typeof PLAN_INPUTS)[number]} name
 * @returns {string}
 */
function input(env, name) {
  return (env[`INPUT_${name.toUpperCase()}`] ?? "").trim();
}
