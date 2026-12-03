import { buildLambdaFunction } from "@repo/lambda-function/build";

import type { KeyRotationConfig } from "../function/types.ts";

const ENTRY = new URL("../function/entry.ts", import.meta.url).pathname;

export { HANDLER } from "@repo/lambda-function/build";

// Synchronous, because CDK builds constructs synchronously. Returns the code of `index.js`, with
// every dependency bundled, the AWS SDK's included, so the function runs the versions tested
// here, and the config baked in.
export function buildKeyRotationFunction(config: KeyRotationConfig): string {
  checkConfig(config);
  return buildLambdaFunction({
    entry: ENTRY,
    define: { KEY_ROTATION_CONFIG: config },
  });
}

// Config is checked when it is built, so a mistake fails synth rather than every run.
function checkConfig({ policy }: KeyRotationConfig): void {
  if (policy.purpose === "") {
    throw new Error("A key policy needs a purpose to bind its keys to");
  }
  const times = {
    periodMs: policy.periodMs,
    minimumLeadMs: policy.minimumLeadMs,
    retiredKeptMs: policy.retiredKeptMs,
    revokedKeptMs: policy.revokedKeptMs,
  };
  for (const [name, time] of Object.entries(times)) {
    // Rotation counts in whole seconds.
    if (!Number.isInteger(time) || time < 1000) {
      throw new Error(
        `A key policy's ${name} is a whole number of milliseconds, a second or more`,
      );
    }
  }
}
