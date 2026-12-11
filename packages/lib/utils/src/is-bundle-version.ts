// A bundle's version: the version of a domain's code, as its pipeline names it. It is
// `MAJOR.MINOR.PATCH`, as semantic versioning writes one, and nothing more: no `v`, no
// pre-release and no build metadata, so versions compare by their numbers alone. Pre-releases
// would need semantic versioning's full precedence rules.
//
// Each part is at most nine digits, so it is a safe integer, and has no leading zero, so a version
// is written one way.

const BUNDLE_VERSION = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;

export function isBundleVersion(value: string): boolean {
  return BUNDLE_VERSION.test(value);
}
