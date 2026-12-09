// The package a domain installs, built into dist/ with its own manifest, which pnpm publishes in
// place of this one. The workspace's packages are bundled in, since they are not published. The
// peers stay imports, so a domain's schemas, its gateway calls and the SDK share the domain's own
// copy of each, and every gateway call has the caller context the SDK sets. The dependencies stay
// imports too, installed beside the SDK, as Pino loads modules of its own.
//
// Five entries: the index, `testing`, the `flex` command, and `lambda` and `openapi`, which only the
// command uses: it bundles `lambda` into a domain's function, and `openapi` with the domain's module
// to build its document. The index and `testing` are exported. Nothing the index or `lambda`
// imports imports `testing`, so the harness never reaches a domain's function. Code the entries
// share is in shared chunks, so a domain's function holds one copy.

import { readFileSync } from "node:fs";
import path from "node:path";

import { sortedNames } from "@repo/utils/sorted-names";
import { defineConfig } from "rolldown";
import { dts } from "rolldown-plugin-dts";

interface Manifest {
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly dependencies: Readonly<Record<string, string>>;
  readonly peerDependencies: Readonly<Record<string, string>>;
}

const manifest = JSON.parse(
  readFileSync(path.join(import.meta.dirname, "package.json"), "utf-8"),
) as Manifest;

const deps = [
  ...Object.keys(manifest.dependencies),
  ...Object.keys(manifest.peerDependencies),
];

const source = (...parts: string[]) =>
  path.join(import.meta.dirname, "src", ...parts);

export default defineConfig({
  // Module names in the output are relative to this, so they do not carry the directory the
  // build ran in.
  cwd: import.meta.dirname,
  input: {
    index: source("index.ts"),
    testing: source("testing", "index.ts"),
    flex: source("bin", "flex.ts"),
    lambda: source("lambda", "handler.ts"),
    openapi: source("openapi", "document.ts"),
  },
  platform: "node",
  transform: {
    define: { SDK_VERSION: JSON.stringify(manifest.version) },
  },
  external: (id) =>
    deps.some((name) => id === name || id.startsWith(`${name}/`)),
  plugins: [
    // Declarations for the exported entries alone, from each module's own annotations. The
    // compiler emits none for a file it reaches through node_modules, which is how the workspace
    // links its packages.
    dts({
      generator: "oxc",
      tsconfig: false,
      cwd: import.meta.dirname,
      entry: ["src/index.ts", "src/testing/index.ts"],
    }),
    {
      name: "manifest",
      generateBundle(_options, bundle) {
        this.emitFile({
          type: "asset",
          fileName: "package.json",
          source: `${JSON.stringify(
            {
              name: manifest.name,
              version: manifest.version,
              description: manifest.description,
              type: "module",
              exports: {
                ".": { types: "./index.d.ts", default: "./index.js" },
                "./testing": {
                  types: "./testing.d.ts",
                  default: "./testing.js",
                },
              },
              bin: { flex: "./flex.js" },
              files: sortedNames(Object.keys(bundle)),
              sideEffects: false,
              dependencies: manifest.dependencies,
              peerDependencies: manifest.peerDependencies,
            },
            null,
            2,
          )}\n`,
        });
      },
    },
  ],
  output: {
    dir: path.join(import.meta.dirname, "dist"),
    // The release packs and digests every file here, so nothing an earlier build wrote may stay.
    cleanDir: true,
    format: "esm",
    entryFileNames: "[name].js",
    // Named without a hash, so the package's files are the same from one build to the next.
    chunkFileNames: "[name].js",
  },
});
