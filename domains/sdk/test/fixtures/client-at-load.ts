// A helper module that creates its client as it loads, which the test file that imports it reaches.

import { createTestClient } from "../../src/testing/index.ts";
import { domain } from "./harness.ts";

export const created = createTestClient(domain, { gateways: "mocked" }).then(
  () => undefined,
  (error: unknown) => error,
);
