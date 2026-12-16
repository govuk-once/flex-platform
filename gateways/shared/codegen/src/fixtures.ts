import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

import {
  type GatewaySchemas,
  isSecureClaim,
  type JSONSchema,
  SECURE_CLAIMS,
  type SecureClaims,
} from "@repo/gateway-core";
import {
  answerAs,
  CALLER_REFERENCE,
  FIXTURE_ERROR_CODES,
  type GatewayFixtures,
  type OperationFixture,
} from "@repo/gateway-mock";
import { isMockAnswerName } from "@repo/platform-contract/mock-answers";
import { isRecord } from "@repo/utils/is-record";
import { isScalar } from "@repo/utils/is-scalar";
import { ownValue } from "@repo/utils/own-value";
import { ProblemsError } from "@repo/utils/problems-error";
import { sortedNames } from "@repo/utils/sorted-names";
import type { ErrorObject } from "ajv";

import type { CompiledValidators } from "./emit-validators.ts";
import { FIXTURES_DIR } from "./layout.ts";

// A gateway's fixtures, as its mock answers from them: one file for each operation in
// `fixtures/`, named for it. Every operation has one, and every one holds up against the latest
// schemas, or nothing is generated. The checks are what keep the mock honest: a fixture whose data
// the real gateway would refuse, or whose case no input can reach, would teach a caller something
// untrue about the gateway.

export class FixturesError extends ProblemsError {
  constructor(
    gatewayId: string,
    problems: readonly string[],
    options?: ErrorOptions,
  ) {
    super(
      `Gateway ${JSON.stringify(gatewayId)} fixtures do not hold up:`,
      problems,
      [],
      options,
    );
  }
}

const FIXTURE_FILE = /^(.+)\.json$/;

/** Where an operation's fixture is kept, relative to the gateway. */
export const fixturePath = (operation: string): string =>
  path.join(FIXTURES_DIR, `${operation}.json`);

/**
 * The operations a gateway's `fixtures/` holds a file for, and anything else in it, which is a
 * problem: a file that is not an operation's would never be read. No directory holds none.
 */
export async function fixtureNames(
  gatewayDir: string,
): Promise<{ names: readonly string[]; problems: readonly string[] }> {
  let entries;
  try {
    entries = await readdir(path.resolve(gatewayDir, FIXTURES_DIR), {
      withFileTypes: true,
    });
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") {
      return { names: [], problems: [] };
    }
    throw cause;
  }

  const names: string[] = [];
  const problems: string[] = [];
  for (const entry of entries) {
    const name = FIXTURE_FILE.exec(entry.name)?.[1];
    if (entry.isFile() && name !== undefined) {
      names.push(name);
    } else {
      problems.push(
        `${path.join(FIXTURES_DIR, entry.name)} is not an operation's fixture, which is a file named <operation>.json`,
      );
    }
  }
  return { names: sortedNames(names), problems };
}

/** One fixture file, parsed and nothing more. */
export async function readFixtureFile(
  gatewayDir: string,
  operation: string,
): Promise<unknown> {
  const text = await readFile(
    path.resolve(gatewayDir, fixturePath(operation)),
    "utf-8",
  );
  return JSON.parse(text);
}

/**
 * Every operation's fixture, checked against the latest schemas. Throws with every problem at
 * once, so one run says all of it.
 */
export async function loadFixtures(
  gatewayDir: string,
  gatewayId: string,
  compiled: CompiledValidators,
): Promise<GatewayFixtures> {
  const { schemas } = compiled;
  const { names, problems: listed } = await fixtureNames(gatewayDir);
  const problems = [...listed];
  const held = new Set(names);

  for (const operation of sortedNames(Object.keys(schemas.operations))) {
    if (!held.has(operation)) {
      problems.push(
        `${fixturePath(operation)} is missing: every operation needs a fixture, and \`pnpm fixtures\` writes one for each that has none`,
      );
    }
  }

  // Read at once, then checked in the order of their names, so the problems come out the same
  // way every run.
  const read = await Promise.all(
    names.map(async (operation) => ({
      operation,
      read: Object.hasOwn(schemas.operations, operation)
        ? await readFixture(gatewayDir, operation)
        : undefined,
    })),
  );

  const fixtures: Record<string, OperationFixture> = {};
  for (const { operation, read: fixture } of read) {
    if (fixture === undefined) {
      problems.push(
        `${fixturePath(operation)} is for an operation the gateway does not declare`,
      );
    } else if ("unreadable" in fixture) {
      problems.push(
        `${fixturePath(operation)} cannot be read as JSON: ${fixture.unreadable}`,
      );
    } else {
      const found = fixtureProblems(operation, fixture.value, compiled);
      problems.push(
        ...found.map((problem) => `${fixturePath(operation)}: ${problem}`),
      );
      if (found.length === 0) {
        fixtures[operation] = fixture.value as OperationFixture;
      }
    }
  }

  if (problems.length > 0) throw new FixturesError(gatewayId, problems);
  return fixtures;
}

// One fixture file, or why it could not be read.
async function readFixture(
  gatewayDir: string,
  operation: string,
): Promise<{ value: unknown } | { unreadable: string }> {
  try {
    return { value: await readFixtureFile(gatewayDir, operation) };
  } catch (cause) {
    return {
      unreadable: cause instanceof Error ? cause.message : String(cause),
    };
  }
}

/** Everything wrong with one operation's fixture. */
export function fixtureProblems(
  operation: string,
  value: unknown,
  compiled: CompiledValidators,
): string[] {
  if (!isRecord(value)) return ["is not an object"];
  const problems = unknownKeys(
    value,
    ["default", "cases", "answers"],
    "the fixture",
  );

  if (Object.hasOwn(value, "default")) {
    answerProblems(operation, value.default, "default", compiled, problems);
  } else {
    problems.push("has no default, the answer when no case matches");
  }

  if (Object.hasOwn(value, "cases")) {
    if (Array.isArray(value.cases)) {
      value.cases.forEach((candidate: unknown, index) => {
        const where = `cases[${index}]`;
        answerProblems(operation, candidate, where, compiled, problems, [
          "when",
        ]);
        if (isRecord(candidate)) {
          caseProblems(operation, candidate, where, compiled, problems);
        }
      });
    } else {
      problems.push("cases is not a list");
    }
  }

  if (Object.hasOwn(value, "answers")) {
    namedProblems(operation, value.answers, compiled, problems);
  }
  return problems;
}

// The answers a test chooses by name.
function namedProblems(
  operation: string,
  answers: unknown,
  compiled: CompiledValidators,
  problems: string[],
): void {
  if (!isRecord(answers)) {
    problems.push("answers is not an object");
    return;
  }
  for (const [name, answer] of Object.entries(answers)) {
    if (isMockAnswerName(name)) {
      answerProblems(operation, answer, `answers.${name}`, compiled, problems);
    } else {
      problems.push(
        `answers has ${JSON.stringify(name)}, which is not an answer's name: "mock-" and then lowercase words joined with hyphens`,
      );
    }
  }
}

function unknownKeys(
  value: Readonly<Record<string, unknown>>,
  known: readonly string[],
  where: string,
): string[] {
  return Object.keys(value)
    .filter((key) => !known.includes(key))
    .map((key) => `${where} has ${JSON.stringify(key)}, which it cannot`);
}

// An answer: an outcome with its data, or an error. `more` names what else it may hold here.
function answerProblems(
  operation: string,
  answer: unknown,
  where: string,
  compiled: CompiledValidators,
  problems: string[],
  more: readonly string[] = [],
): void {
  if (!isRecord(answer)) {
    problems.push(`${where} is not an object`);
    return;
  }
  problems.push(
    ...unknownKeys(
      answer,
      ["outcome", "data", "error", "meta", ...more],
      where,
    ),
  );

  const hasOutcome = Object.hasOwn(answer, "outcome");
  const hasError = Object.hasOwn(answer, "error");
  if (hasOutcome === hasError) {
    problems.push(`${where} needs either an outcome or an error`);
  } else if (hasOutcome) {
    outcomeProblems(operation, answer, where, compiled, problems);
  } else {
    errorProblems(answer, where, problems);
  }

  if (Object.hasOwn(answer, "meta")) {
    metaProblems(answer.meta, `${where}.meta`, compiled, problems);
  }
}

// What a case holds beside its answer: the inputs it is for.
function caseProblems(
  operation: string,
  candidate: Readonly<Record<string, unknown>>,
  where: string,
  { schemas }: CompiledValidators,
  problems: string[],
): void {
  const operationSchemas = schemas.operations[operation];
  if (!Object.hasOwn(candidate, "when")) {
    problems.push(`${where} has no when, the inputs it answers`);
  } else if (!isRecord(candidate.when)) {
    problems.push(`${where}.when is not an object`);
  } else if (operationSchemas !== undefined) {
    whenProblems(
      candidate.when,
      operationSchemas.input,
      `${where}.when`,
      schemas,
      problems,
    );
  }
}

function outcomeProblems(
  operation: string,
  answer: Readonly<Record<string, unknown>>,
  where: string,
  compiled: CompiledValidators,
  problems: string[],
): void {
  const { outcome } = answer;
  const declared = compiled.schemas.operations[operation]?.outcomes ?? {};
  if (typeof outcome !== "string" || !Object.hasOwn(declared, outcome)) {
    problems.push(
      `${where}.outcome is not one the operation declares: ${sortedNames(Object.keys(declared)).join(", ")}`,
    );
  } else if (Object.hasOwn(answer, "data")) {
    const references = referenceProblems(answer.data, `${where}.data`);
    const validate = compiled.outcome(operation, outcome);
    if (references.length > 0) {
      problems.push(...references);
    } else if (!validate(answerAs(answer.data, SAMPLE_CALLER))) {
      problems.push(
        `${where}.data is not what outcome "${outcome}" may hold: ${described(validate.errors)}`,
      );
    }
  } else {
    // Written out even when the outcome holds nothing, so a fixture says what the mock answers.
    problems.push(`${where} has no data for outcome "${outcome}"`);
  }
}

// A caller for checking data that refers to one: the data must hold up whoever calls.
const SAMPLE_CALLER = Object.fromEntries(
  SECURE_CLAIMS.map((claim) => [claim, `mock-${claim}`]),
) as SecureClaims;

// Every reference to the caller in an outcome's data names a claim, and is nothing else.
function referenceProblems(value: unknown, where: string): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((item: unknown, index) =>
      referenceProblems(item, `${where}[${index}]`),
    );
  }
  if (!isRecord(value)) return [];
  if (!Object.hasOwn(value, CALLER_REFERENCE)) {
    return Object.entries(value).flatMap(([key, item]) =>
      referenceProblems(item, `${where}.${key}`),
    );
  }
  const problems: string[] = [];
  if (Object.keys(value).length !== 1) {
    problems.push(
      `${where} refers to the caller, so it holds nothing beside ${JSON.stringify(CALLER_REFERENCE)}`,
    );
  }
  if (!isSecureClaim(value[CALLER_REFERENCE])) {
    problems.push(
      `${where}.${CALLER_REFERENCE} is not a claim the caller token carries: ${SECURE_CLAIMS.join(", ")}`,
    );
  }
  return problems;
}

function errorProblems(
  answer: Readonly<Record<string, unknown>>,
  where: string,
  problems: string[],
): void {
  const codes: readonly unknown[] = FIXTURE_ERROR_CODES;
  if (!codes.includes(answer.error)) {
    problems.push(
      `${where}.error is not a code the execution step raises: ${FIXTURE_ERROR_CODES.join(", ")}`,
    );
  }
  if (Object.hasOwn(answer, "data")) {
    problems.push(`${where} has data, which an error cannot`);
  }
}

function metaProblems(
  meta: unknown,
  where: string,
  compiled: CompiledValidators,
  problems: string[],
): void {
  if (!isRecord(meta)) {
    problems.push(`${where} is not an object`);
    return;
  }
  const declared = compiled.schemas.meta ?? {};
  for (const [name, value] of Object.entries(meta)) {
    if (!Object.hasOwn(declared, name)) {
      problems.push(`${where}.${name} is not a name the gateway reports`);
    } else if (!isScalar(value) || !compiled.meta(name)(value)) {
      problems.push(`${where}.${name} is not what its schema allows`);
    }
  }
}

// Every field `when` names is one the input declares, so no case is one no input can reach.
function whenProblems(
  when: Readonly<Record<string, unknown>>,
  schema: JSONSchema,
  where: string,
  schemas: GatewaySchemas,
  problems: string[],
): void {
  if (Object.keys(when).length === 0) {
    problems.push(`${where} names no field, so it would match every input`);
    return;
  }
  for (const [field, expected] of Object.entries(when)) {
    const fieldSchema = declaredField(schema, field, schemas.defs ?? {});
    if (fieldSchema === undefined) {
      problems.push(
        `${where}.${field} is not a field the input declares, so no input can match it`,
      );
    } else if (isRecord(expected)) {
      whenProblems(
        expected,
        fieldSchema,
        `${where}.${field}`,
        schemas,
        problems,
      );
    }
  }
}

// The schema of a field an object's schema declares, wherever the schema declares it: its own
// properties, a definition it refers to, a branch it composes, or the schema it gives any name.
function declaredField(
  schema: unknown,
  field: string,
  defs: Readonly<Record<string, JSONSchema>>,
  followed: ReadonlySet<string> = new Set(),
): JSONSchema | undefined {
  if (!isRecord(schema)) return undefined;
  return (
    referredField(schema, field, defs, followed) ??
    propertyField(schema, field) ??
    composedField(schema, field, defs, followed) ??
    patternField(schema, field) ??
    (isRecord(schema.additionalProperties)
      ? schema.additionalProperties
      : undefined)
  );
}

// Through a reference, once each, so a definition that refers to itself ends.
function referredField(
  schema: Readonly<Record<string, unknown>>,
  field: string,
  defs: Readonly<Record<string, JSONSchema>>,
  followed: ReadonlySet<string>,
): JSONSchema | undefined {
  const ref = schema.$ref;
  if (typeof ref !== "string" || followed.has(ref)) return undefined;
  return declaredField(
    ownValue(defs, ref),
    field,
    defs,
    new Set([...followed, ref]),
  );
}

function propertyField(
  schema: Readonly<Record<string, unknown>>,
  field: string,
): JSONSchema | undefined {
  if (!isRecord(schema.properties)) return undefined;
  const property = ownValue(schema.properties, field);
  return isRecord(property) ? property : undefined;
}

function composedField(
  schema: Readonly<Record<string, unknown>>,
  field: string,
  defs: Readonly<Record<string, JSONSchema>>,
  followed: ReadonlySet<string>,
): JSONSchema | undefined {
  for (const keyword of ["allOf", "anyOf", "oneOf"]) {
    const branches = schema[keyword];
    if (!Array.isArray(branches)) continue;
    for (const branch of branches) {
      const found = declaredField(branch, field, defs, followed);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

function patternField(
  schema: Readonly<Record<string, unknown>>,
  field: string,
): JSONSchema | undefined {
  if (!isRecord(schema.patternProperties)) return undefined;
  for (const [pattern, property] of Object.entries(schema.patternProperties)) {
    if (isRecord(property) && new RegExp(pattern, "u").test(field)) {
      return property;
    }
  }
  return undefined;
}

// Where a fixture's own data failed: its paths are the fixture's, not a caller's, so they are
// said in full.
export function described(errors: ErrorObject[] | null | undefined): string {
  if (!errors || errors.length === 0) return "it fails validation";
  return errors
    .map(
      (error) =>
        `${error.instancePath || "/"} ${error.message ?? "is invalid"}`,
    )
    .join("; ");
}
