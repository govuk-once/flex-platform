// The action: uploads the workspace's bundle as its version, releases it, and waits for it to be
// live, from a GitHub Actions job.
//
// Running it again for the same version and code is no failure: each step finds its work done.

import { readInputs } from "./inputs.js";
import { releaseBundle } from "./release.js";
import { waitForRelease } from "./status.js";
import {
  builtBundle,
  exitCode,
  requirePinned,
  stepTokens,
  writeOutput,
} from "./step.js";
import { jobEnvironment } from "./token.js";
import { uploadBundle } from "./upload.js";

/** @import { Options } from "./api.js" */
/** @import { Io } from "./step.js" */

/** The outputs `action.yml` declares, which a test holds it to. */
export const OUTPUTS = /** @type {const} */ ([
  "version",
  "sha256",
  "release-id",
  "function-version",
  "moved",
]);

const ASK_EVERY_MS = 5000;

/**
 * Runs the action, and answers the step's exit code.
 *
 * @param {Io} io
 * @returns {Promise<number>}
 */
export function run(io) {
  return exitCode(io, release, "The release failed");
}

/**
 * @param {Io} io
 * @returns {Promise<void>}
 */
async function release(io) {
  const { env } = io;
  // A job that runs this action can release the domain.
  requirePinned(env, "domains/release-action");
  const inputs = readInputs(env);
  const { bundle, version } = builtBundle(io, inputs.bundle);

  const network = io.fetch !== undefined && { fetch: io.fetch };
  const clock = io.now !== undefined && { now: io.now };
  const token = stepTokens(io, inputs.api);
  const { api, domain } = inputs;
  const environment = await jobEnvironment(token);
  /** @type {Options} */
  const options = { api, environment, domain, token, ...network };

  const uploaded = await uploadBundle(bundle, version, options);
  output(io, "version", version);
  output(io, "sha256", uploaded.sha256);
  io.print(
    uploaded.outcome === "uploaded"
      ? `Uploaded ${version} as ${uploaded.key}`
      : `The platform already holds ${version}, as ${uploaded.key}. Nothing to upload.`,
  );

  // A bundle that was already there is released too: its last release may have failed. Where it
  // is already live, the platform changes nothing and says so.
  const releaseId = await releaseBundle(uploaded, options);
  output(io, "release-id", releaseId);
  io.print(
    `Asked the platform to release ${version} to ${environment}: release ${releaseId}`,
  );

  const { moved, functionVersion } = await waitForRelease(releaseId, {
    ...options,
    waitMs: inputs.waitMs,
    intervalMs: ASK_EVERY_MS,
    progress: io.print,
    ...clock,
    ...(io.sleep !== undefined && { sleep: io.sleep }),
  });
  if (functionVersion !== undefined) {
    output(io, "function-version", functionVersion);
  }
  output(io, "moved", String(moved !== false));
  const at =
    functionVersion === undefined
      ? ""
      : `, function version ${functionVersion}`;
  const went =
    moved === false
      ? `${domain} ${version} is already live in ${environment}${at}. Nothing to do.`
      : `${domain} ${version} is live in ${environment}${at}`;
  io.print(went);

  if (env.GITHUB_STEP_SUMMARY !== undefined) {
    io.appendFile(
      env.GITHUB_STEP_SUMMARY,
      [
        `### ${went}`,
        "",
        "| | |",
        "|---|---|",
        `| Bundle | \`${uploaded.sha256}\` |`,
        `| Release | \`${releaseId}\` |`,
        "",
        "",
      ].join("\n"),
    );
  }
}

/**
 * @param {Io} io
 * @param {(typeof OUTPUTS)[number]} name
 * @param {string} value
 * @returns {void}
 */
function output(io, name, value) {
  writeOutput(io, name, value);
}
