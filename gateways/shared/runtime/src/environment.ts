import type { Env } from "@repo/utils/required-env";
import { requiredEnv } from "@repo/utils/required-env";

export function readEnvironment(env: Env = process.env): string {
  return requiredEnv("FLEX_ENVIRONMENT", env);
}
