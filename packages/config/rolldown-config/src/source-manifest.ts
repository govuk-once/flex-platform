import { readFileSync } from "node:fs";
import path from "node:path";

import { isRecord } from "@repo/utils/is-record";

type Dependencies = Readonly<Record<string, string>>;

/** What a package's build takes from its own manifest. */
export interface SourceManifest {
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly dependencies: Dependencies;
  readonly peerDependencies: Dependencies;
}

function text(manifest: Record<string, unknown>, field: string): string {
  const value = manifest[field];
  if (typeof value !== "string") {
    throw new TypeError(`The manifest's ${field} is not a string.`);
  }
  return value;
}

function dependencies(
  manifest: Record<string, unknown>,
  field: string,
): Dependencies {
  const value = manifest[field] ?? {};
  if (!isRecord(value)) {
    throw new TypeError(`The manifest's ${field} is not an object.`);
  }
  return Object.fromEntries(
    Object.entries(value).map(([name, range]) => {
      if (typeof range !== "string") {
        throw new TypeError(`The manifest's ${field} gives ${name} no range.`);
      }
      return [name, range];
    }),
  );
}

/** Reads `<directory>/package.json`, with a dependency field it leaves out as `{}`. */
export function sourceManifest(directory: string): SourceManifest {
  const manifest: unknown = JSON.parse(
    readFileSync(path.join(directory, "package.json"), "utf-8"),
  );
  if (!isRecord(manifest)) {
    throw new TypeError(`${directory}/package.json is not an object.`);
  }
  return {
    name: text(manifest, "name"),
    version: text(manifest, "version"),
    description: text(manifest, "description"),
    dependencies: dependencies(manifest, "dependencies"),
    peerDependencies: dependencies(manifest, "peerDependencies"),
  };
}
