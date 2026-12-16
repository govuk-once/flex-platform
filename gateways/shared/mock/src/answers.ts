import {
  FIXTURE_ERROR_CODES,
  type FixtureErrorCode,
  type GatewayFixtures,
} from "./fixtures.ts";

/**
 * Every answer a test may choose from a gateway's mock, by operation: any code a fixture may give,
 * and each answer the operation's fixture names. `TNamed` is the names, for each operation whose
 * fixture has any.
 */
export type ChoosableAnswers<TOperations, TNamed = Record<never, never>> = {
  readonly [TName in keyof TOperations]: readonly (
    FixtureErrorCode | (TName extends keyof TNamed ? TNamed[TName] : never)
  )[];
};

/**
 * The answers a test may choose, from the gateway's fixtures. A gateway's client package gives them
 * to the domain SDK's test harness, typed as codegen read them, and the mock answers no others.
 */
export function choosableAnswers<
  TOperations = GatewayFixtures,
  TNamed = Record<string, string>,
>(fixtures: GatewayFixtures): ChoosableAnswers<TOperations, TNamed> {
  return Object.fromEntries(
    Object.entries(fixtures).map(([operation, { answers = {} }]) => [
      operation,
      [...FIXTURE_ERROR_CODES, ...Object.keys(answers)],
    ]),
  ) as unknown as ChoosableAnswers<TOperations, TNamed>;
}
