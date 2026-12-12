// The rules the platform holds a name, a version and a release's ID to, and the headers the
// pipeline API names. Nothing is installed where an action runs, so this can't import the
// platform's own. `test/rules.test.ts` holds each to the same answers as the platform's.

/**
 * The header the pipeline API takes the job's token in. Not `Authorization`: CloudFront signs the
 * request for the API, and that header holds its signature.
 */
export const CI_TOKEN_HEADER = "x-flex-ci-token";

/** The header the API answers with its ID for the request in. */
export const CORRELATION_ID_HEADER = "x-correlation-id";

const PLATFORM_NAME = /^[a-z](?:[a-z0-9-]{0,30}[a-z0-9])?$/;

// `MAJOR.MINOR.PATCH` and nothing more: each part at most nine digits with no leading zero, no
// `v`, no pre-release and no build metadata.
const BUNDLE_VERSION = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;

// A UUID of version 7.
const RELEASE_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/**
 * Whether the value could name an environment or a domain in the platform's config.
 *
 * @param {string} value
 * @returns {boolean}
 */
export function isPlatformName(value) {
  return PLATFORM_NAME.test(value);
}

/**
 * @param {string} value
 * @returns {boolean}
 */
export function isBundleVersion(value) {
  return BUNDLE_VERSION.test(value);
}

/**
 * @param {string} value
 * @returns {boolean}
 */
export function isReleaseId(value) {
  return RELEASE_ID.test(value);
}
