// Replaced with the version in the SDK's manifest by its build, which `transform.define` in
// `rolldown.config.ts` sets. Unbundled, as in the workspace, nothing replaces it, and `typeof`
// reads a name that was never declared without throwing.
declare const SDK_VERSION: string | undefined;

/** The version of the SDK the function was built with, or undefined where it runs unbundled. */
export const sdkVersion: string | undefined =
  typeof SDK_VERSION === "string" ? SDK_VERSION : undefined;
