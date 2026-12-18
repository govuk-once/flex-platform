// Helpers that create a test client for a test file, as a domain's own might: so the file the
// harness checks is the test's, not theirs.

import { createTestClient } from "../../src/testing/index.ts";
import { domain } from "./harness.ts";

export const created = () => createTestClient(domain, { gateways: "mocked" });

export async function createdLater() {
  await Promise.resolve();
  return createTestClient(domain, { gateways: "mocked" });
}

// From a timer's callback, which no test file's frame reaches.
export const createdUnseen = () =>
  new Promise((resolve) => {
    setTimeout(() => {
      resolve(createTestClient(domain, { gateways: "mocked" }));
    }, 0);
  });
