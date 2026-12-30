import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { sortedNames } from "@repo/utils/sorted-names";
import type { RolldownOutput } from "rolldown";

/**
 * The packages whose modules a build holds, by name, the built package's own included. A module
 * bundled in leaves no import, so only this shows that a library was.
 */
export function bundledPackages({ output }: RolldownOutput): string[] {
  const modules = output.flatMap((file) =>
    file.type === "chunk" ? file.moduleIds : [],
  );
  return sortedNames(
    new Set(modules.map((module) => packageOf(path.dirname(module)))),
  );
}

// By the nearest manifest with a name: a library may keep others without one below its own.
function packageOf(directory: string): string {
  const file = path.join(directory, "package.json");
  if (existsSync(file)) {
    const { name } = JSON.parse(readFileSync(file, "utf-8")) as {
      name?: string;
    };
    if (name !== undefined) return name;
  }
  const parent = path.dirname(directory);
  if (parent === directory)
    throw new Error("A bundled module is in no package");
  return packageOf(parent);
}
