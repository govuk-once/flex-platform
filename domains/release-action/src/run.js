// The action: uploads the workspace's bundle as its version, releases it, and waits for it to be
// live, from a GitHub Actions job.
//
// Running it again for the same version and code is no failure: each step finds its work done.

import path from "node:path";

import { readInputs } from "./inputs.js";
import { releaseBundle } from "./release.js";
import { waitForRelease } from "./status.js";
import { jobEnvironment, jobTokens } from "./token.js";
import { uploadBundle } from "./upload.js";
import { bundleVersion } from "./version.js";

/** @import { Options } from "./api.js" */
/** @import { Env } from "./inputs.js" */

/**
 * What the action reaches outside itself through, which a test replaces.
 *
 * @typedef {object} Io
 * @property {Env} env
 * @property {(file: string) => Buffer} readFile Throws when there is no such file.
 * @property {(file: string, text: string) => void} appendFile
 * @property {(line: string) => void} print Writes a line to the step's output, which the runner
 *   reads for commands.
 * @property {typeof fetch} [fetch]
 * @property {() => number} [now]
 * @property {(ms: number) => Promise<void>} [sleep]
 */

/** The outputs `action.yml` declares, which a test holds it to. */
export const OUTPUTS = /** @type {const} */ ([
  "version",
  "sha256",
  "release-id",
  "function-version",
  "moved",
]);

const ASK_EVERY_MS = 5000;

// Beside the bundle, where `flex build` writes the version it built.
const VERSION_FILE = "version";

// A commit, in full. A branch or a tag can be moved to other code, and a job that runs this
// action can release the domain.
const COMMIT = /^[0-9a-f]{40}$/;

/**
 * Runs the action, and answers the step's exit code.
 *
 * @param {Io} io
 * @returns {Promise<number>}
 */
export async function run(io) {
  try {
    await release(io);
    return 0;
  } catch (error) {
    // The message alone, never the rest of the error.
    const message =
      error instanceof Error ? error.message : "The release failed";
    io.print(`::error::${escaped(message)}`);
    return 1;
  }
}

/**
 * @param {Io} io
 * @returns {Promise<void>}
 */
async function release(io) {
  const { env } = io;
  if (!COMMIT.test(env.GITHUB_ACTION_REF ?? "")) {
    throw new Error(
      "Pin this action to a commit, as `uses: govuk-once/flex-platform/domains/release-action@<the commit's full SHA>`. It doesn't run from a branch or a tag",
    );
  }
  const inputs = readInputs(env);
  const workspace = env.GITHUB_WORKSPACE ?? ".";
  const bundlePath = path.resolve(workspace, inputs.bundle);
  const bundle = read(
    io,
    bundlePath,
    "The workspace has no bundle at the path `bundle` names. Build it before this step, with `flex build`",
  );
  const version = bundleVersion(
    read(
      io,
      path.join(path.dirname(bundlePath), VERSION_FILE),
      "The bundle has no `version` file beside it. Build both before this step, with `flex build`",
    ).toString("utf8"),
  );

  const network = io.fetch !== undefined && { fetch: io.fetch };
  const clock = io.now !== undefined && { now: io.now };
  const token = jobTokens({
    api: inputs.api,
    tokenRequestUrl: variable(env, "ACTIONS_ID_TOKEN_REQUEST_URL"),
    tokenRequestToken: variable(env, "ACTIONS_ID_TOKEN_REQUEST_TOKEN"),
    secret: (value) => {
      io.print(`::add-mask::${escaped(value)}`);
    },
    ...network,
    ...clock,
  });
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
 * @param {string} file
 * @param {string} missing What to say when the file can't be read.
 * @returns {Buffer}
 */
function read(io, file, missing) {
  try {
    return io.readFile(file);
  } catch {
    throw new Error(missing);
  }
}

/**
 * @param {Env} env
 * @param {string} name
 * @returns {string}
 */
function variable(env, name) {
  const value = env[name];
  if (value === undefined || value === "") {
    throw new Error(
      "The job can't ask GitHub for its token. Give the job the permission `id-token: write`",
    );
  }
  return value;
}

// Every value written is a version, a hash, an ID or a short code, each held to its form before
// it gets here, so none can hold a line break and start an output of its own.
/**
 * @param {Io} io
 * @param {(typeof OUTPUTS)[number]} name
 * @param {string} value
 * @returns {void}
 */
function output(io, name, value) {
  if (io.env.GITHUB_OUTPUT !== undefined) {
    io.appendFile(io.env.GITHUB_OUTPUT, `${name}=${value}\n`);
  }
}

// How the runner takes a command's value, so that no value ends the command's line.
/**
 * @param {string} value
 * @returns {string}
 */
function escaped(value) {
  return value
    .replaceAll("%", "%25")
    .replaceAll("\r", "%0D")
    .replaceAll("\n", "%0A");
}
