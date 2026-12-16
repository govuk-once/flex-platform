// What a test chooses a gateway's mock to answer, in place of what its fixture would. The choice
// names operations and answers the mock has, never data of the test's own, so the deployed mock can
// answer the same.

import { MOCK_GATEWAYS_MAX_LENGTH } from "@repo/platform-contract/headers";
import {
  type MockAnswers,
  mockGatewaysHeader,
} from "@repo/platform-contract/mock-answers";
import { ownValue } from "@repo/utils/own-value";

/** Every answer a test may choose from a gateway's mock, by operation, as the mock carries them. */
export type AnswerLists = Readonly<Record<string, readonly string[]>>;

/** What `answering` reads of a mock. */
export interface AnsweringMock {
  readonly gatewayId: string;
  readonly answers: AnswerLists;
}

export type AnsweringMocks = Readonly<Record<string, AnsweringMock>>;

/**
 * The answers a test chooses: for each gateway, by the name the domain gives it, the answer to each
 * operation it chooses one for. An answer is an error code, such as `NOT_FOUND`, or the name of an
 * answer in the operation's fixture.
 */
export type AnswerChoice<Mocks extends AnsweringMocks> = {
  readonly [Name in keyof Mocks]?: {
    readonly [
      Operation in keyof Mocks[Name]["answers"]
    ]?: Mocks[Name]["answers"][Operation][number];
  };
};

type Choice = Readonly<
  Record<string, Readonly<Record<string, string | undefined>> | undefined>
>;

/**
 * `chosen` with the answers in `choice`, which replace any for the same operation. Refuses what a
 * mock doesn't have, with every problem, so a test fails where it names the answer, and the same in
 * process as against the deployed domain.
 */
export function withAnswers(
  mocks: AnsweringMocks,
  chosen: MockAnswers,
  choice: Choice,
): MockAnswers {
  const problems: string[] = [];
  const answers = new Map(Object.entries(chosen));

  for (const [name, operations = {}] of Object.entries(choice)) {
    const mock = ownValue(mocks, name);

    if (mock === undefined) {
      problems.push(
        `${JSON.stringify(name)}: the domain declares no gateway of this name`,
      );
      continue;
    }

    const more = chosenOperations(operations);

    for (const [operation, answer] of more) {
      const where = `${JSON.stringify(name)}: ${JSON.stringify(operation)}`;
      const choosable = ownValue(mock.answers, operation);

      if (choosable === undefined) {
        problems.push(`${where} is not one of the gateway's operations`);
      } else if (!choosable.includes(answer)) {
        problems.push(
          `${where} can't answer ${JSON.stringify(answer)}, only ${choosable.join(", ")}`,
        );
      }
    }
    if (more.length > 0) {
      answers.set(mock.gatewayId, {
        ...answers.get(mock.gatewayId),
        ...Object.fromEntries(more),
      });
    }
  }

  const merged = Object.fromEntries(answers);
  const gatewayIds = Object.values(mocks).map(({ gatewayId }) => gatewayId);

  // The Frontdoor refuses a longer choice, so one is refused in process too.
  if (
    mockGatewaysHeader(gatewayIds, merged).length > MOCK_GATEWAYS_MAX_LENGTH
  ) {
    problems.push("more answers than one request can choose");
  }
  if (problems.length > 0) {
    throw new TypeError(
      `The test client's answers are wrong:\n${problems.join("\n")}`,
    );
  }

  return merged;
}

// An operation given `undefined`, as a test may write one it chooses nothing for, isn't chosen.
function chosenOperations(
  operations: Readonly<Record<string, string | undefined>>,
): readonly (readonly [string, string])[] {
  return Object.entries(operations).flatMap(([operation, answer]) =>
    answer === undefined ? [] : [[operation, answer] as const],
  );
}
