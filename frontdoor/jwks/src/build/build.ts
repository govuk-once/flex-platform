import { buildLambdaFunction } from "@repo/lambda-function/build";

import type { JwksConfig } from "../function/types.ts";

const ENTRY = new URL("../function/entry.ts", import.meta.url).pathname;

// Synchronous, because CDK builds constructs synchronously. Returns the code of `index.js`, with
// every dependency bundled, the AWS SDK's included, so the function runs the versions tested
// here, and the config baked in.
export function buildJwksFunction(config: JwksConfig): string {
  checkConfig(config);
  return buildLambdaFunction({
    entry: ENTRY,
    define: { JWKS_CONFIG: config },
  });
}

// Config is checked when it is built, so a mistake fails synth rather than every request.
function checkConfig(config: JwksConfig): void {
  if (config.publicKeysTable === "") {
    throw new Error(
      "The JWKS function needs the table of public keys it reads",
    );
  }
}
