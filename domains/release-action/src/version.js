// The bundle's version when the workflow names none: the `version` in `package.json`. The
// platform records the bundle under it, and it names that one bundle for good, so it changes
// whenever the bundle's bytes do.

import { field } from "./api.js";
import { isBundleVersion } from "./rules.js";

/**
 * The version a `package.json` holds, given the file's text.
 *
 * @param {string} packageJson
 * @returns {string}
 */
export function bundleVersion(packageJson) {
  const version = field(parsed(packageJson), "version");
  if (typeof version !== "string" || !isBundleVersion(version)) {
    throw new Error(
      "package.json's version must be MAJOR.MINOR.PATCH, such as 1.4.2, and nothing more",
    );
  }
  return version;
}

/**
 * @param {string} text
 * @returns {unknown}
 */
function parsed(text) {
  try {
    return /** @type {unknown} */ (JSON.parse(text));
  } catch {
    return undefined;
  }
}
