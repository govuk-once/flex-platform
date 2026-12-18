// Where a domain's tests send their requests, `@govuk-once/flex-domain-sdk/testing/target`: its own
// entry, so a test runner's configuration can ask without loading the harness. The platform's test
// action sets `FLEX_TEST_PIPELINE_API`, and with it set the test client sends to the deployed
// domain. Read when asked, never as the module loads.

import { PIPELINE_API } from "./pipeline-api.ts";

/**
 * `"deployed"` where a test client sends to the deployed domain, through the Frontdoor, as it does
 * in the platform's test action; otherwise `"in-process"`.
 */
export type TestTarget = "in-process" | "deployed";

/**
 * Where a test client sends its requests: to the deployed domain once the platform's test action
 * sets `FLEX_TEST_PIPELINE_API`, and to the domain in this process otherwise. An empty value is
 * not set.
 */
export function testTarget(
  env: Readonly<Record<string, string | undefined>> = process.env,
): TestTarget {
  return (env[PIPELINE_API] ?? "") === "" ? "in-process" : "deployed";
}
