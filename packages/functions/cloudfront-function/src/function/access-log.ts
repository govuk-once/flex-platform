// eslint-disable-next-line @typescript-eslint/triple-slash-reference -- the runtime's module has no package to import its types from, and an ambient declaration reaches every program that bundles this module only by a reference
/// <reference path="./cloudfront.d.ts" />
import cf from "cloudfront";

// Only an entry point imports this module, through its own path: the runtime's module exists in
// CloudFront alone, so a test of anything that imported it could not load without mocking it.

/** Writes the value into the request's record in the distribution's access log. */
export function writeAccessLog(value: string): void {
  cf.logCustomData(value);
}
