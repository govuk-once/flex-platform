import type { FunctionUrlEvent } from "@repo/lambda-function";

import { fieldsOf } from "../body.ts";
import { badRequest, noTestUsers, testUsersCreated } from "../responses.ts";
import type { RouteHandler } from "../router.ts";
import { logOutcome } from "../telemetry.ts";
import { MAX_TEST_USERS } from "../test-users.ts";

const FIELDS: ReadonlySet<string> = new Set(["count"]);

// `{ "count": <1 to MAX_TEST_USERS> }`, and nothing else.
function countOf(event: FunctionUrlEvent): number | "body" | "count" {
  const fields = fieldsOf(event, FIELDS);
  if (fields === "body") return fields;

  const count = fields.get("count");
  return typeof count === "number" &&
    Number.isSafeInteger(count) &&
    count >= 1 &&
    count <= MAX_TEST_USERS
    ? count
    : "count";
}

// Makes new test users for the domain's tests, in an environment that trusts them, and answers
// with a token for each and the Frontdoor to send their requests to.
export const testUsers: RouteHandler = async (
  options,
  { event, traceId, target, details, request },
) => {
  const testing = options.testing(target.environment);
  if (testing === undefined) {
    logOutcome("ci_test_users_not_accepted", request(), details);
    return noTestUsers(traceId);
  }
  const count = countOf(event);
  if (typeof count === "string") {
    logOutcome("ci_test_users_invalid", request(), {
      ...details,
      reason: count,
    });
    return badRequest(traceId);
  }

  const tokens = await options.createTestUsers(testing, target.domain, count);
  logOutcome("ci_test_users_created", request(), { ...details, count });
  return testUsersCreated(traceId, { frontdoor: testing.frontdoor, tokens });
};
