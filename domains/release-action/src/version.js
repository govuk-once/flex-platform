// The bundle's version: what the `version` file beside the bundle holds, which `flex build` writes
// with it. The platform records the bundle under it, and it names that one bundle for good, so it
// changes whenever the bundle's bytes do.

import { isBundleVersion } from "./rules.js";

/**
 * The version a `version` file holds, given the file's text.
 *
 * @param {string} text
 * @returns {string}
 */
export function bundleVersion(text) {
  const version = text.trim();
  if (!isBundleVersion(version)) {
    throw new Error(
      "The version beside the bundle must be MAJOR.MINOR.PATCH, such as 1.4.2, and nothing more. `flex build` writes it",
    );
  }
  return version;
}
