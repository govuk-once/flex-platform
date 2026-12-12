// What Lambda runs. Only the build bundles this module: it replaces JWKS_INVALIDATION_CONFIG with
// one environment's config.
import { requiredEnv } from "@repo/utils/required-env";

import { awsPorts } from "./aws.ts";
import { createHandler } from "./handler.ts";
import type { JwksInvalidationConfig } from "./types.ts";

declare const JWKS_INVALIDATION_CONFIG: JwksInvalidationConfig;

export const handler = createHandler(
  awsPorts(JWKS_INVALIDATION_CONFIG, requiredEnv("AWS_REGION")),
  () => new Date(),
);
