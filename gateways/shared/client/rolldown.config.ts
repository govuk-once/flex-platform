// The package a domain installs, built into dist/ with its own manifest, which is published in
// place of this one. The shared gateway types and utils are bundled in, since they are not
// published. The peers stay out, so a domain's own copy of the Lambda SDK serves every gateway's
// client and takes its fixes without a release of ours.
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

const { name, version, description, peerDependencies } = sourceManifest(
  import.meta.dirname,
);

export default defineConfig({
  // Module names in the output are relative to this, so they do not carry the directory the
  // build ran in.
  cwd: import.meta.dirname,
  // The SDK's entry apart from a domain's, and the entry gateways' mocks are built on. What they
  // share is chunks they share, so a domain has one caller context and one GatewayInvocationError
  // however its code reaches the client.
  input: {
    index: path.join(import.meta.dirname, "src", "index.ts"),
    caller: path.join(import.meta.dirname, "src", "caller.ts"),
    mock: path.join(import.meta.dirname, "src", "mock.ts"),
  },
  platform: "node",
  external: externalTo(Object.keys(peerDependencies)),
  plugins: [
    declarations(),
    manifestPlugin({
      name,
      version,
      description,
      exported: ["index", "caller", "mock"],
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
