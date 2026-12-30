// What the builds of the packages a domain installs agree on. Each build composes its own options
// from these parts.
export { bundledPackages } from "./bundled-packages.ts";
export { declarations } from "./declarations.ts";
export { externalTo } from "./external-to.ts";
export { manifestPlugin, type PackageManifest } from "./manifest.ts";
export { PACKAGE_OUTPUT } from "./package-output.ts";
export { type SourceManifest, sourceManifest } from "./source-manifest.ts";
