import { base } from "@repo/eslint-config";
import { defineConfig } from "eslint/config";

export default defineConfig(base, {
  // The action's sources are JavaScript, checked against the types their comments declare. The
  // type check finds a name that isn't defined, and knows Node's globals, which this rule
  // doesn't. typescript-eslint turns the rule off for TypeScript for the same reason.
  files: ["src/**/*.js"],
  rules: { "no-undef": "off" },
});
