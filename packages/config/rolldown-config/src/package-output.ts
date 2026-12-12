import type { OutputOptions } from "rolldown";

/**
 * A published package's output: ES modules, each file named without a hash, so the package's
 * files are the same from one build to the next. A release digests every file a build writes.
 */
export const PACKAGE_OUTPUT = {
  format: "esm",
  entryFileNames: "[name].js",
  chunkFileNames: "[name].js",
} as const satisfies OutputOptions;
