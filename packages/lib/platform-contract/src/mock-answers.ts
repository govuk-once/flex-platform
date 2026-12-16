// What a test user may choose a gateway's mock to answer. The test harness sends the choice in the
// header that names the mocks, the edge signs it into the caller token, and the mock answers with
// it. The three take its form from here.

/**
 * The answers a test user chose: for each gateway, by id, the answer to each operation they chose
 * one for. An answer is an error code, or the name of an answer the operation's fixture holds.
 */
export type MockAnswers = Readonly<
  Record<string, Readonly<Record<string, string>>>
>;

// An operation is named by a JavaScript identifier.
const OPERATION = /^[A-Za-z_$][\w$]*$/;

const ERROR_CODE = /^[A-Z]+(?:_[A-Z]+)*$/;

const ANSWER_NAME = /^mock(?:-[a-z0-9]+)+$/;

/**
 * Whether a name has the form of a fixture's answer, such as `mock-no-push-id`. The prefix keeps
 * it apart from a real value, and from an error code.
 */
export function isMockAnswerName(name: string): boolean {
  return ANSWER_NAME.test(name);
}

/**
 * Whether a choice has the form of one: an operation's name, and an error code or an answer's name.
 * Only the gateway's mock knows which it has.
 */
export function isMockAnswerChoice(operation: string, answer: string): boolean {
  return (
    OPERATION.test(operation) &&
    (ERROR_CODE.test(answer) || isMockAnswerName(answer))
  );
}

/**
 * The header that chooses these gateways' mocks and these answers: each gateway's id, then
 * `;<operation>=<answer>` for each answer chosen, with a comma between gateways. An answer for a
 * gateway that isn't listed is left out, since only a mock gives one.
 */
export function mockGatewaysHeader(
  gatewayIds: readonly string[],
  answers: MockAnswers,
): string {
  const entryFor = (gatewayId: string): string => {
    const chosen = Object.entries(answers).find(([id]) => id === gatewayId);
    const choices = Object.entries(chosen === undefined ? {} : chosen[1]).map(
      ([operation, answer]) => `${operation}=${answer}`,
    );
    return [gatewayId, ...choices].join(";");
  };

  return gatewayIds.map(entryFor).join(",");
}
