// What the package's two actions share as a step of a job: what a step reaches outside itself
// through, the commit it must be pinned to, the bundle and version it finds in the workspace, the
// job's token, and how it writes an output or an error for the runner.

import path from "node:path";

import { jobTokens } from "./token.js";
import { bundleVersion } from "./version.js";

/** @import { Env } from "./inputs.js" */

/**
 * What an action reaches outside itself through, which a test replaces.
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

// Beside the bundle, where `flex build` writes the version it built.
const VERSION_FILE = "version";

// A commit, in full. A branch or a tag can be moved to other code, and a job that runs an action
// here sends it the job's token.
const COMMIT = /^[0-9a-f]{40}$/;

/**
 * Runs a step, and answers its exit code.
 *
 * @param {Io} io
 * @param {(io: Io) => Promise<void>} step
 * @param {string} failed What to say of an error that isn't one.
 * @returns {Promise<number>}
 */
export async function exitCode(io, step, failed) {
  try {
    await step(io);
    return 0;
  } catch (error) {
    // The message alone, never the rest of the error.
    const message = error instanceof Error ? error.message : failed;
    io.print(`::error::${escaped(message)}`);
    return 1;
  }
}

/**
 * Throws unless the job names the action by a commit.
 *
 * @param {Env} env
 * @param {string} action The action's path in this repository, such as `domains/release-action`.
 * @returns {void}
 */
export function requirePinned(env, action) {
  if (!COMMIT.test(env.GITHUB_ACTION_REF ?? "")) {
    throw new Error(
      `Pin this action to a commit, as \`uses: govuk-once/flex-platform/${action}@<the commit's full SHA>\`. It doesn't run from a branch or a tag`,
    );
  }
}

/**
 * The workspace's bundle, and the version in the `version` file beside it.
 *
 * @param {Io} io
 * @param {string} bundle The bundle's path, from the workspace.
 * @returns {{ readonly bundle: Buffer, readonly version: string }}
 */
export function builtBundle(io, bundle) {
  const bundlePath = path.resolve(io.env.GITHUB_WORKSPACE ?? ".", bundle);
  return {
    bundle: read(
      io,
      bundlePath,
      "The workspace has no bundle at the path `bundle` names. Build it before this step, with `flex build`",
    ),
    version: bundleVersion(
      read(
        io,
        path.join(path.dirname(bundlePath), VERSION_FILE),
        "The bundle has no `version` file beside it. Build both before this step, with `flex build`",
      ).toString("utf8"),
    ),
  };
}

/**
 * Where the job's tokens come from, each named to the runner as a secret. See `jobTokens`.
 *
 * @param {Io} io
 * @param {string} api The pipeline API's address, which is each token's audience.
 * @returns {() => Promise<string>}
 */
export function stepTokens(io, api) {
  return jobTokens({
    api,
    tokenRequestUrl: variable(io.env, "ACTIONS_ID_TOKEN_REQUEST_URL"),
    tokenRequestToken: variable(io.env, "ACTIONS_ID_TOKEN_REQUEST_TOKEN"),
    secret: (value) => {
      io.print(`::add-mask::${escaped(value)}`);
    },
    ...(io.fetch !== undefined && { fetch: io.fetch }),
    ...(io.now !== undefined && { now: io.now }),
  });
}

// Every value written is a version, a hash, an ID or a short code, each held to its form before
// it gets here, so none can hold a line break and start an output of its own.
/**
 * @param {Io} io
 * @param {string} name
 * @param {string} value
 * @returns {void}
 */
export function writeOutput(io, name, value) {
  if (io.env.GITHUB_OUTPUT !== undefined) {
    io.appendFile(io.env.GITHUB_OUTPUT, `${name}=${value}\n`);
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
