import { buildLambdaFunction } from "@repo/lambda-function/build";

import type { JwksInvalidationConfig } from "../function/types.ts";

const ENTRY = new URL("../function/entry.ts", import.meta.url).pathname;

/** The JWKS invalidation function's bundle, with one environment's config baked in. */
export function buildJwksInvalidationFunction(
  config: JwksInvalidationConfig,
): string {
  if (config.distributionIdParameter === "") {
    throw new Error(
      "The JWKS invalidation function needs the parameter that holds the distribution's ID",
    );
  }
  return buildLambdaFunction({
    entry: ENTRY,
    define: { JWKS_INVALIDATION_CONFIG: config },
  });
}
