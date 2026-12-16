import type { MetaValue } from "@repo/gateway-core";

// A gateway's fixtures: what its mock answers each operation with, in place of the upstream.
// Codegen reads them from the gateway's `fixtures/` directory, one file for each operation, and
// checks them against the latest schemas before it writes anything. So these types describe
// fixtures that already hold up, and nothing here checks them again.

/**
 * The codes a fixture may answer with: those a driver raises at the execution step. The steps
 * before it produce their own codes from the request, in the mock as in the gateway, so a fixture
 * cannot name `INVALID_INPUT`, `OPERATION_NOT_FOUND`, `UNAUTHENTICATED` or a secure code.
 * `INTERNAL` is a bug, not an answer.
 *
 * Written without `satisfies`, so its declaration can be written from this module alone, as a
 * gateway's client package bundles it. The executor, which raises them, fails to compile for one
 * that is no error code.
 */
export const FIXTURE_ERROR_CODES = [
  "NOT_FOUND",
  "RATE_LIMITED",
  "UPSTREAM_CONTRACT_VIOLATION",
  "UPSTREAM_ERROR",
  "UPSTREAM_REJECTED",
  "UPSTREAM_TIMEOUT",
  "UPSTREAM_UNAVAILABLE",
] as const;

export type FixtureErrorCode = (typeof FIXTURE_ERROR_CODES)[number];

/** What the mock reports beside an answer, by the names the gateway's schemas declare. */
export type FixtureMeta = Readonly<Record<string, MetaValue>>;

/**
 * An outcome and its data, which the outcome's schema accepts. Anywhere in the data, an object
 * `{ "$caller": "<claim>" }` stands for that claim of the caller token, such as `pushId`.
 */
export interface FixtureOutcome {
  readonly outcome: string;
  readonly data: unknown;
  readonly meta?: FixtureMeta;
}

/** A failure, as a driver would raise it. */
export interface FixtureError {
  readonly error: FixtureErrorCode;
  readonly meta?: FixtureMeta;
}

export type FixtureAnswer = FixtureOutcome | FixtureError;

/**
 * An answer for the inputs `when` describes. `when` is a partial input: each object in it is
 * read field by field, and anything else, an array included, has to equal the input's value at
 * that place.
 */
export type FixtureCase = FixtureAnswer & {
  readonly when: Readonly<Record<string, unknown>>;
};

/**
 * One operation's file: its cases, tried in order, and the answer when none matches. `answers` are
 * the ones no input reaches, by name, for a test to choose.
 */
export interface OperationFixture {
  readonly default: FixtureAnswer;
  readonly cases?: readonly FixtureCase[];
  readonly answers?: Readonly<Record<string, FixtureAnswer>>;
}

/** Every operation's fixture, by the operation's name. */
export type GatewayFixtures = Readonly<Record<string, OperationFixture>>;
