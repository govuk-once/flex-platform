import { service } from "@repo/eslint-config";
import { defineConfig } from "eslint/config";

// The runtime's exceptions are marked on their own lines, where each covers least.
export default defineConfig(...service, {
  linterOptions: { noInlineConfig: false },
});
