import { base, cloudfrontFunction } from "@repo/eslint-config";
import { defineConfig } from "eslint/config";

// The CloudFront Function bundles the token's header, so that module keeps to its runtime and
// imports nothing.
export default defineConfig(...base, {
  files: ["src/ci-token.ts"],
  ...cloudfrontFunction([]),
});
