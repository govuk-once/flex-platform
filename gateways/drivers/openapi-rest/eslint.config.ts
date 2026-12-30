import { driver, noNetwork } from "@repo/eslint-config";
import { defineConfig } from "eslint/config";

const RUNTIME = {
  group: ["**/runtime/**"],
  allowTypeImports: true,
  message:
    "Only createExecutor and an auth part's create reach the runtime, and they import it dynamically.",
};

// Codegen loads whatever these files import, so what a gateway runs on is left to runtime/.
const RUNTIME_PACKAGES = {
  regex: "^(@aws-sdk/|@smithy/|@repo/gateway-runtime$)",
  allowTypeImports: true,
  message: "Import this from runtime/, so loading a configuration doesn't.",
};

// What a generated entry point imports ends up in the deployed gateway, a dynamic import
// included, and derive/ brings an OpenAPI parser with it. The definition names it instead.
const DERIVE = {
  group: ["**/derive/**", "@scalar/*"],
  message:
    "Nothing a gateway's configuration or runtime imports may reach derive/: the definition gives it as the deriveSchemasModule URL, so its parser is never bundled.",
};

// Codegen evaluates config/ and the shared modules; only a dynamic import, which this rule does
// not see, reaches runtime/: createExecutor's, or an auth part's create. Types may cross. Nothing
// but the command that updates a gateway's schemas reaches derive/, by the name the definition
// gives it.
export default defineConfig(
  ...driver,
  {
    // What codegen runs: a configuration reaches no network, and deriving only what it is given.
    files: ["src/*.ts", "src/config/**/*.ts", "src/derive/**/*.ts"],
    ignores: ["src/**/*.test.ts"],
    extends: [noNetwork("Read an upstream's description with sources.load.")],
  },
  {
    files: ["src/*.ts", "src/config/**/*.ts"],
    ignores: ["src/**/*.test.ts"],
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        { patterns: [RUNTIME, RUNTIME_PACKAGES, DERIVE] },
      ],
    },
  },
  {
    files: ["src/runtime/**/*.ts"],
    ignores: ["src/**/*.test.ts"],
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        { patterns: [DERIVE] },
      ],
    },
  },
  {
    files: ["src/derive/**/*.ts"],
    ignores: ["src/**/*.test.ts"],
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        { patterns: [RUNTIME] },
      ],
    },
  },
);
