import { sortedNames } from "@repo/utils/sorted-names";
import type { Plugin } from "rolldown";

type Dependencies = Readonly<Record<string, string>>;

export interface PackageManifest {
  readonly name: string;
  readonly version: string;
  readonly description: string;
  /** The entries the package exports, by name: `index` as `"."`, any other as `"./<name>"`. */
  readonly exported: readonly string[];
  readonly bin?: Readonly<Record<string, string>>;
  readonly dependencies?: Dependencies;
  readonly peerDependencies: Dependencies;
}

const exportsOf = (exported: readonly string[]) =>
  Object.fromEntries(
    exported.map((name) => [
      name === "index" ? "." : `./${name}`,
      { types: `./${name}.d.ts`, default: `./${name}.js` },
    ]),
  );

/** The text of the manifest a package is published under, listing `files` as its files. */
export function manifestText(
  manifest: PackageManifest,
  files: Iterable<string>,
): string {
  const { bin, dependencies } = manifest;
  return `${JSON.stringify(
    {
      name: manifest.name,
      version: manifest.version,
      description: manifest.description,
      type: "module",
      exports: exportsOf(manifest.exported),
      ...(bin === undefined ? {} : { bin }),
      files: sortedNames(files),
      sideEffects: false,
      ...(dependencies === undefined ? {} : { dependencies }),
      peerDependencies: manifest.peerDependencies,
    },
    null,
    2,
  )}\n`;
}

/** Writes the package's `package.json` beside its files, listing every file the build wrote. */
export function manifestPlugin(manifest: PackageManifest): Plugin {
  return {
    name: "manifest",
    generateBundle(_options, bundle) {
      this.emitFile({
        type: "asset",
        fileName: "package.json",
        source: manifestText(manifest, Object.keys(bundle)),
      });
    },
  };
}
