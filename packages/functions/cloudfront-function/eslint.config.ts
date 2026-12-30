import { base, cloudfrontFunction } from "@repo/eslint-config";
import { defineConfig } from "eslint/config";

// A function bundles everything under src/function, so all of it runs in that runtime. The build
// runs in Node.
export default defineConfig(
  ...base,
  {
    files: ["src/function/**/*.ts"],
    ignores: ["**/*.test.ts"],
    ...cloudfrontFunction([
      "@repo/cloudfront-js-utils",
      "@repo/platform-contract",
    ]),
  },
  {
    // The runtime's module has no package to import its types from, and an ambient declaration reaches
    // every program that bundles this module only by a reference.
    files: ["src/function/access-log.ts"],
    rules: { "@typescript-eslint/triple-slash-reference": "off" },
  },
);
