import { base, cloudfrontFunction } from "@repo/eslint-config";
import { defineConfig } from "eslint/config";

// A CloudFront Function reads these contracts as every other part of the platform does, so the
// whole package is held to what the cloudfront-js runtime has.
export default defineConfig(...base, {
  files: ["src/**/*.ts"],
  ignores: ["**/*.test.ts"],
  ...cloudfrontFunction([]),
});
