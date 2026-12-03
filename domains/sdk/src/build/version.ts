// The version a build is of: the one the command names, or the `version` in the domain's
// package.json. The build writes it beside the bundle, where a release reads it, and into the
// OpenAPI document, so both name the one version.

import { readFile } from "node:fs/promises";
import path from "node:path";

import { isBundleVersion } from "@repo/utils/is-bundle-version";
import { isRecord } from "@repo/utils/is-record";

const FORM = "MAJOR.MINOR.PATCH, such as 1.4.2, and nothing more";

async function manifestVersion(cwd: string): Promise<unknown> {
  let text: string;

  try {
    text = await readFile(path.join(cwd, "package.json"), "utf-8");
  } catch {
    throw new Error(
      "There is no package.json here to read the version from. Run the command in the domain's repository, or name the version with --version",
    );
  }

  try {
    const manifest: unknown = JSON.parse(text);

    return isRecord(manifest) ? manifest.version : undefined;
  } catch {
    return undefined;
  }
}

/** Throws for a version that is not in the platform's form, naming where it was read from. */
export async function buildVersion(
  named: string | undefined,
  cwd: string,
): Promise<string> {
  if (named !== undefined) {
    if (!isBundleVersion(named)) throw new Error(`--version must be ${FORM}`);

    return named;
  }

  const version = await manifestVersion(cwd);

  if (typeof version !== "string" || !isBundleVersion(version)) {
    throw new Error(
      `package.json's version must be ${FORM}. Set it there, or name the version with --version`,
    );
  }

  return version;
}
