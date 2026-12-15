// The plan action: asks the platform what releasing the workspace's bundle as its version would
// do in an environment, from a GitHub Actions job, and releases nothing.
//
// Whatever the answer, the step succeeds: the workflow decides what each outcome means for it,
// such as whether to start the job that releases. The step fails only when it can't ask, or the
// platform refuses to answer.

import { sha256Hex } from "./api.js";
import { readPlanInputs } from "./inputs.js";
import { planRelease } from "./plan.js";
import {
  builtBundle,
  exitCode,
  requirePinned,
  stepTokens,
  writeOutput,
} from "./step.js";

/** @import { Plan } from "./plan.js" */
/** @import { Io } from "./step.js" */

/** The outputs `plan/action.yml` declares, which a test holds it to. */
export const PLAN_OUTPUTS = /** @type {const} */ ([
  "outcome",
  "version",
  "sha256",
  "live-version",
]);

/**
 * Runs the action, and answers the step's exit code.
 *
 * @param {Io} io
 * @returns {Promise<number>}
 */
export function runPlan(io) {
  return exitCode(io, plan, "The plan failed");
}

/**
 * @param {Io} io
 * @returns {Promise<void>}
 */
async function plan(io) {
  const { env } = io;
  requirePinned(env, "domains/release-action/plan");
  const { api, environment, domain, bundle: bundlePath } = readPlanInputs(env);
  const { bundle, version } = builtBundle(io, bundlePath);
  const sha256 = sha256Hex(bundle);

  const planned = await planRelease(
    { version, sha256 },
    {
      api,
      environment,
      domain,
      token: stepTokens(io, api),
      ...(io.fetch !== undefined && { fetch: io.fetch }),
    },
  );
  output(io, "outcome", planned.outcome);
  output(io, "version", version);
  output(io, "sha256", sha256);
  if (planned.liveVersion !== undefined) {
    output(io, "live-version", planned.liveVersion);
  }

  const said = `${domain} ${version} ${sentence(planned, version, environment)}`;
  io.print(said);
  if (env.GITHUB_STEP_SUMMARY !== undefined) {
    io.appendFile(env.GITHUB_STEP_SUMMARY, `${said}\n`);
  }
}

// What the plan means, after the domain and the version, as one line.
/**
 * @param {Plan} planned
 * @param {string} version
 * @param {string} environment
 * @returns {string}
 */
function sentence({ outcome, liveVersion }, version, environment) {
  switch (outcome) {
    case "release":
      return liveVersion === undefined
        ? `would be released to ${environment}`
        : `would be released to ${environment}, over ${liveVersion}`;
    case "live":
      return `is already live in ${environment}`;
    case "held":
      return `would not be released to ${environment}: ${version} is already another bundle. Raising the version releases it`;
    case "superseded":
      return liveVersion === undefined
        ? `would not be released to ${environment}: a later version is live`
        : `would not be released to ${environment}: ${liveVersion} is live`;
  }
}

/**
 * @param {Io} io
 * @param {(typeof PLAN_OUTPUTS)[number]} name
 * @param {string} value
 * @returns {void}
 */
function output(io, name, value) {
  writeOutput(io, name, value);
}
