import type { Plugin } from "rolldown";
import { dts, type Options } from "rolldown-plugin-dts";

/**
 * Declarations from each module's own annotations, read as rolldown reads the modules. The
 * compiler emits none for a file it reaches through node_modules, which is how the workspace links
 * its packages.
 */
export function declarations(
  options: Pick<Options, "cwd" | "entry"> = {},
): Plugin[] {
  return dts({ ...options, generator: "oxc", tsconfig: false });
}
