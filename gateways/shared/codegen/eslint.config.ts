import { base, noNetwork } from "@repo/eslint-config";
import { defineConfig } from "eslint/config";

export default defineConfig(
  {
    ignores: ["**/bin/**"],
  },
  ...base,
  {
    // The one module that fetches, so what a run may reach is decided in one place.
    files: ["src/**/*.ts"],
    ignores: ["src/**/*.test.ts", "src/schema-sources.ts"],
    extends: [noNetwork("Read an upstream's description with schemaSources.")],
  },
);
