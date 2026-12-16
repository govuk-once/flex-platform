import { isDeepStrictEqual } from "node:util";

import type { DriverLogFields } from "@repo/gateway-core";
import { GatewayError } from "@repo/gateway-runtime/errors";
import type {
  ChosenAnswers,
  HandlerExecuteFn,
} from "@repo/gateway-runtime/handler";
import { isRecord } from "@repo/utils/is-record";
import { ownValue } from "@repo/utils/own-value";

import { choosableAnswers } from "./answers.ts";
import { answerAs } from "./caller.ts";
import {
  FIXTURE_ERROR_CODES,
  type FixtureAnswer,
  type FixtureCase,
  type GatewayFixtures,
  type OperationFixture,
} from "./fixtures.ts";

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

// An answer, and which it is. The fields name what the fixture holds, never what matched it: the
// input is the caller's.
interface Selected {
  readonly answer: FixtureAnswer;
  readonly from: DriverLogFields;
}

// The answer a test user chose for the operation. It has been checked to be one of the mock's.
function chosenAnswer(fixture: OperationFixture, choice: string): Selected {
  const from = { fixture: "chosen", answer: choice };
  const named = ownValue(fixture.answers ?? {}, choice);
  if (named !== undefined) return { answer: named, from };
  const error = FIXTURE_ERROR_CODES.find((code) => code === choice);
  if (error === undefined) {
    throw new GatewayError("INTERNAL", "The chosen answer is not the mock's");
  }
  return { answer: { error }, from };
}

function fixtureAnswer(fixture: OperationFixture, input: unknown): Selected {
  const cases: readonly FixtureCase[] = fixture.cases ?? [];
  const index = cases.findIndex((candidate) => matches(candidate.when, input));
  const answer = cases[index];
  return answer === undefined
    ? { answer: fixture.default, from: { fixture: "default" } }
    : { answer, from: { fixture: "case", case: index } };
}

/**
 * An executor that answers from fixtures rather than an upstream. The runtime routes, validates
 * and checks bindings before it, and validates what it answers, as it does for a driver's.
 */
export function createMockExecutor(
  fixtures: GatewayFixtures,
): HandlerExecuteFn {
  // A Map, since the operation name is the runtime's to give at request time.
  const byOperation = new Map(Object.entries(fixtures));
  const choosable = choosableAnswers(fixtures);

  // The edge knows no gateway's answers, so it signs any of the right form. The whole choice is
  // checked on every call, whichever operation it is for: ignoring a part the mock doesn't have
  // would answer a test with something it didn't choose.
  const isAnswerable = (chosen: ChosenAnswers): boolean =>
    Object.entries(chosen).every(([operation, answer]) =>
      ownValue(choosable, operation)?.includes(answer),
    );

  return (ctx, operation, input, chosen) => {
    const fixture = byOperation.get(operation);
    if (fixture === undefined) {
      // Codegen refuses a gateway with an operation that has no fixture, so this is a mock built
      // some other way.
      return Promise.reject(
        new GatewayError("INTERNAL", "The operation has no fixture"),
      );
    }

    if (!isAnswerable(chosen)) {
      // As a caller who didn't choose the mock is refused: the token asks for what isn't here. The
      // message leaves out the choice, which is the caller's text.
      return Promise.reject(
        new GatewayError(
          "UNAUTHENTICATED",
          "The caller token chooses an answer this gateway's mock doesn't have",
        ),
      );
    }

    const choice = ownValue(chosen, operation);
    const { answer, from } =
      choice === undefined
        ? fixtureAnswer(fixture, input)
        : chosenAnswer(fixture, choice);
    ctx.log.info("Answered from fixtures", from);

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
