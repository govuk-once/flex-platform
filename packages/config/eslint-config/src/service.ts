import { defineConfig } from "eslint/config";

import { base } from "./base.ts";
import { NO_INLINE_CONFIG } from "./no-inline-config.ts";
import { noNetwork } from "./no-network.ts";

// Services must not make network calls directly — all upstream access goes through a gateway.
export const service = defineConfig(
  ...base,
  { linterOptions: NO_INLINE_CONFIG },
  ...noNetwork("Services must not make network calls directly. Use a gateway."),
);
