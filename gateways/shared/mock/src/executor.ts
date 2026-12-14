import { isDeepStrictEqual } from "node:util";

import type { ExecuteFn } from "@repo/gateway-core";
import { GatewayError } from "@repo/gateway-runtime/errors";
import { isRecord } from "@repo/utils/is-record";

import { answerAs } from "./caller.ts";
import type { FixtureCase, GatewayFixtures } from "./fixtures.ts";

// Whether an input is one a case describes. Own fields only, as a validator reads them: the
// input came from `JSON.parse`, so `Object.prototype` is behind it.
export function matches(
  when: Readonly<Record<string, unknown>>,
  input: unknown,
): boolean {
  if (!isRecord(input)) return false;
  return Object.entries(when).every(([field, expected]) => {
    if (!Object.hasOwn(input, field)) return false;
    const actual = input[field];
    return isRecord(expected)
      ? matches(expected, actual)
      : isDeepStrictEqual(expected, actual);
  });
}

/**
 * An executor that answers from fixtures rather than an upstream. The runtime routes, validates
 * and checks bindings before it, and validates what it answers, as it does for a driver's.
 */
export function createMockExecutor(fixtures: GatewayFixtures): ExecuteFn {
  // A Map, since the operation name is the runtime's to give at request time.
  const byOperation = new Map(Object.entries(fixtures));

  return (ctx, operation, input) => {
    const fixture = byOperation.get(operation);
    if (fixture === undefined) {
      // Codegen refuses a gateway with an operation that has no fixture, so this is a mock built
      // some other way.
      return Promise.reject(
        new GatewayError("INTERNAL", "The operation has no fixture"),
      );
    }

    const cases: readonly FixtureCase[] = fixture.cases ?? [];
    const index = cases.findIndex((candidate) =>
      matches(candidate.when, input),
    );
    const answer = cases[index] ?? fixture.default;
    // Which answer, never what matched it: the input is the caller's.
    ctx.log.info(
      "Answered from fixtures",
      index === -1 ? { fixture: "default" } : { fixture: "case", case: index },
    );

    for (const [name, value] of Object.entries(answer.meta ?? {})) {
      ctx.meta(name, value);
    }
    if ("error" in answer) {
      return Promise.reject(
        new GatewayError(answer.error, `The fixture answers ${answer.error}`),
      );
    }
    // A failure to answer rejects, as every other failure here does.
    return Promise.resolve().then(() => ({
      outcome: answer.outcome,
      data: answerAs(answer.data, ctx.caller),
    }));
  };
}
