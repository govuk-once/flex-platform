// What Lambda runs. Only the build bundles this module: it replaces KEY_ROTATION_CONFIG with one
// kind's config in one environment.
import { requiredEnv } from "@repo/utils/required-env";

import { awsPorts } from "./aws.ts";
import { createHandler } from "./handler.ts";
import type { KeyRotationConfig } from "./types.ts";

declare const KEY_ROTATION_CONFIG: KeyRotationConfig;

export const handler = createHandler(
  awsPorts(KEY_ROTATION_CONFIG, requiredEnv("AWS_REGION")),
  KEY_ROTATION_CONFIG.policy,
  () => new Date(),
);
