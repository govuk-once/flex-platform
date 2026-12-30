// The package a domain installs, built into dist/ with its own manifest, which is published in
// place of this one. The workspace's packages are bundled in, since they are not published. The
// peers stay imports, so a domain's schemas, its gateway calls and the SDK share the domain's own
// copy of each, and every gateway call has the caller context the SDK sets. The dependencies stay
// imports too, installed beside the SDK, as Pino loads modules of its own.
//
// Six entries: the index, `testing`, `testing/target`, the `flex` command, and `lambda` and
// `openapi`, which only the command uses: it bundles `lambda` into a domain's function, and
// `openapi` with the domain's module to build its document. The index, `testing` and
// `testing/target` are exported. `testing/target` stands alone, so a test runner's configuration
// can load it without the harness. Nothing the index or `lambda` imports imports either testing
// entry, so the harness never reaches a domain's function. Code the entries
// share is in shared chunks, so a domain's function holds one copy.
//
// The release packs dist/ itself. `publishConfig` in package.json is for a publish run by hand
// here: `directory` makes it take dist/, not the sources, and `linkDirectory: false` keeps the
// workspace linked to the sources.

import path from "node:path";

import {
  declarations,
  externalTo,
  manifestPlugin,
  PACKAGE_OUTPUT,
  sourceManifest,
} from "@repo/rolldown-config";
import { defineConfig } from "rolldown";

const { name, version, description, dependencies, peerDependencies } =
  sourceManifest(import.meta.dirname);

const source = (...parts: string[]) =>
  path.join(import.meta.dirname, "src", ...parts);

export default defineConfig({
  // Module names in the output are relative to this, so they do not carry the directory the
  // build ran in.
  cwd: import.meta.dirname,
  input: {
    index: source("index.ts"),
    testing: source("testing", "index.ts"),
    "testing/target": source("testing", "target.ts"),
    flex: source("bin", "flex.ts"),
    lambda: source("lambda", "handler.ts"),
    openapi: source("openapi", "document.ts"),
  },
  platform: "node",
  transform: {
    define: { SDK_VERSION: JSON.stringify(version) },
  },
  external: externalTo([
    ...Object.keys(dependencies),
    ...Object.keys(peerDependencies),
  ]),
  plugins: [
    // Declarations for the exported entries alone.
    declarations({
      cwd: import.meta.dirname,
      entry: [
        "src/index.ts",
        "src/testing/index.ts",
        "src/testing/target.ts",
      ],
    }),
    manifestPlugin({
      name,
      version,
      description,
      exported: ["index", "testing", "testing/target"],
      bin: { flex: "./flex.js" },
      dependencies,
      peerDependencies,
    }),
  ],
  output: {
    dir: path.join(import.meta.dirname, "dist"),
    // The release packs and digests every file here, so nothing an earlier build wrote may stay.
    cleanDir: true,
    ...PACKAGE_OUTPUT,
  },
});
