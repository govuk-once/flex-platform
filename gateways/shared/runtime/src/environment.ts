import type { Env } from "@repo/utils/required-env";
import { requiredEnv } from "@repo/utils/required-env";

export interface GatewayEnvironment {
  readonly environment: string;
  readonly functionVersion: string;
}

export function readEnvironment(env: Env = process.env): GatewayEnvironment {
  return {
    environment: requiredEnv("FLEX_ENVIRONMENT", env),
    functionVersion: requiredEnv("AWS_LAMBDA_FUNCTION_VERSION", env),
  };
}
