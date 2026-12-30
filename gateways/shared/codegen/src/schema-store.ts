import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import type { GatewaySchemas } from "@repo/gateway-core";
import {
  resolutionProblem,
  subschemasIn,
  UNREAD_KEYWORDS,
} from "@repo/gateway-schema";
import { isRecord } from "@repo/utils/is-record";
import { ProblemsError } from "@repo/utils/problems-error";
import { sortedNames } from "@repo/utils/sorted-names";

import { hiddenInName, hiddenInProse } from "./hidden-text.ts";
import { SCHEMAS_DIR } from "./layout.ts";

// A gateway's schemas as they are kept: one JSON file for each version, numbered from 0001 with
// nothing left out, the highest being the one a gateway is generated from. The width is fixed so
// that the names sort by code unit into the order they were written in, and the latest is found
// by comparing names rather than parsing them.

const VERSION_FILE = /^(\d{4})\.json$/;

const versionName = (index: number): string =>
  String(index + 1).padStart(4, "0");

// Everything wrong with a gateway's schemas directory or with one version in it, reported
// together: the command prints a message and nothing else, so one run has to say all of it.
export class SchemaStoreError extends ProblemsError {
  constructor(
    where: string,
    problems: readonly string[],
    options?: ErrorOptions,
  ) {
    super(`${where}:`, problems, [], options);
  }
}

// The versions a gateway holds, oldest first. A directory that holds anything else, or whose
// numbers leave a gap, is refused rather than read around: a version is history, and a missing
// or a misnamed one is a history that no longer says what was generated from.
export async function schemaVersions(
  gatewayDir: string,
  // A gateway whose first version is about to be written has none, and no directory for them.
  { allowNone = false }: { readonly allowNone?: boolean } = {},
): Promise<string[]> {
  const dir = path.resolve(gatewayDir, SCHEMAS_DIR);
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (cause) {
    if (allowNone && (cause as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw new SchemaStoreError(
      dir,
      [
        `cannot be read; a gateway's schemas are kept in ${SCHEMAS_DIR}/${versionName(0)}.json and the versions after it`,
      ],
      { cause },
    );
  }

  const versions: string[] = [];
  const problems: string[] = [];
  for (const entry of entries) {
    // Dotted entries are what an editor or an operating system leaves behind, as the rest of a
    // gateway's directory is read.
    if (entry.name.startsWith(".")) continue;
    const version = entry.isFile()
      ? VERSION_FILE.exec(entry.name)?.[1]
      : undefined;
    if (version === undefined) {
      problems.push(
        `"${entry.name}" is not a version; a version is a file named as four digits, such as ${versionName(0)}.json`,
      );
    } else {
      versions.push(version);
    }
  }

  const found = sortedNames(versions);
  if (found.length === 0 && problems.length === 0 && !allowNone) {
    problems.push(`holds no versions; the first is ${versionName(0)}.json`);
  }
  found.forEach((version, index) => {
    if (version !== versionName(index) && problems.length === 0) {
      problems.push(
        `versions are numbered from ${versionName(0)} with none left out, and ${versionName(index)}.json is missing`,
      );
    }
  });

  if (problems.length > 0) throw new SchemaStoreError(dir, problems);
  return found;
}

// A name an object literal or an assignment reads as the prototype rather than as a property.
// JSON.parse makes it an ordinary key, so it is refused where a name becomes one of ours.
const UNUSABLE_NAME = "__proto__";

function checkNames(
  names: readonly string[],
  what: string,
  problems: string[],
): void {
  if (names.includes(UNUSABLE_NAME)) {
    problems.push(`${what} cannot be named "${UNUSABLE_NAME}"`);
  }
}

// The same name inside a schema, wherever it appears in one. A `properties` member of this name
// is skipped rather than compiled, a `required` entry naming it reads the prototype and so is
// never missing, and a standalone validator writes its schema back out as a JavaScript object
// literal, where the key sets the prototype and takes its value with it. Each of those leaves a
// schema that says one thing and checks another, so the name is refused throughout rather than
// in the positions one version of a validator generator happens to mishandle. Strings in a list
// are read as well as keys, since `required` and `dependentRequired` name a property as a string.
function checkSchema(value: unknown, where: string, problems: string[]): void {
  if (Array.isArray(value)) {
    if (value.includes(UNUSABLE_NAME)) {
      problems.push(`${where} cannot list "${UNUSABLE_NAME}"`);
    }
    value.forEach((item, index) => {
      checkSchema(item, `${where}[${index}]`, problems);
    });
    return;
  }

  if (!isRecord(value)) return;
  if (Object.hasOwn(value, UNUSABLE_NAME)) {
    problems.push(`${where} cannot declare "${UNUSABLE_NAME}"`);
  }
  for (const [name, member] of Object.entries(value)) {
    checkSchema(member, `${where}.${name}`, problems);
  }
}

// The keywords the comparison cannot see into, those that change what a reference names, and
// references to anything but a definition, which it cannot follow though Ajv can. Found only where
// a schema is: a property may have the same name.
function checkKeywords(
  schema: unknown,
  where: string,
  defs: Readonly<Record<string, unknown>>,
  problems: string[],
): void {
  if (!isRecord(schema)) return;
  for (const [key, held] of Object.entries(schema)) {
    const resolution = resolutionProblem(key, where);
    if (resolution !== undefined) problems.push(resolution);
    if (
      key === "$ref" &&
      !(typeof held === "string" && Object.hasOwn(defs, held))
    ) {
      problems.push(
        `${where} has a "${key}" of ${JSON.stringify(held)}, which names no shared definition in "defs"`,
      );
    }
    if (UNREAD_KEYWORDS.has(key)) {
      problems.push(
        `${where} uses "${key}", which JSON Schema 2020-12 replaced with "dependentSchemas" and "dependentRequired"`,
      );
    }
    for (const inner of subschemasIn(key, held)) {
      checkKeywords(inner, `${where}.${key}`, defs, problems);
    }
  }
}

// One schema, as far as its shape goes: that it is a schema object at all, that nothing in it is
// named what an object literal would read as its prototype, and that the comparison can read it.
function checkSchemaEntry(
  schema: unknown,
  where: string,
  defs: Readonly<Record<string, unknown>>,
  problems: string[],
): void {
  if (!isRecord(schema)) {
    problems.push(`${where} must be a schema object`);
    return;
  }
  checkSchema(schema, where, problems);
  checkKeywords(schema, where, defs, problems);
}

// A map of schemas by name: the names, and each schema under one. Every map a version holds is
// read through here, so a map added to a version later is not a map left out of the checks.
function checkSchemaMap(
  value: unknown,
  label: string,
  where: string,
  what: string,
  defs: Readonly<Record<string, unknown>>,
  problems: string[],
): void {
  if (!isRecord(value)) {
    problems.push(`${label} must be an object of schemas`);
    return;
  }
  checkNames(Object.keys(value), what, problems);
  for (const [name, schema] of Object.entries(value)) {
    checkSchemaEntry(schema, `${where}.${name}`, defs, problems);
  }
}

function checkOnly(
  value: Readonly<Record<string, unknown>>,
  allowed: readonly string[],
  where: string,
  problems: string[],
): void {
  const expected = allowed.map((name) => `"${name}"`).join(", ");
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      problems.push(
        `${where} has an unknown field "${key}"; expected ${expected}`,
      );
    }
  }
}

// The keywords that hold text about a schema, which is written for a person and checks nothing.
const PROSE_KEYWORDS: ReadonlySet<string> = new Set([
  "$comment",
  "description",
  "title",
]);

const hiddenUnder = (keyword: string) =>
  PROSE_KEYWORDS.has(keyword) ? hiddenInProse : hiddenInName;

// A character that does not display. A version is reviewed by a person and its text is written
// into generated code, so one of these would let it show a reviewer one thing and hold another.
// Read from the parsed value, so one written as an escape is found as surely as one written as
// itself.
function hiddenCharacters(
  value: unknown,
  where: string,
  problems: string[],
  hiddenIn = hiddenInName,
): void {
  if (typeof value === "string") {
    const hidden = hiddenIn(value);
    if (hidden !== undefined) {
      problems.push(
        `${where} holds a character that does not display (${hidden})`,
      );
    }
  } else if (Array.isArray(value)) {
    value.forEach((item, index) => {
      hiddenCharacters(item, `${where}.${String(index)}`, problems);
    });
  } else if (isRecord(value)) {
    for (const [key, held] of Object.entries(value)) {
      const hidden = hiddenInName(key);
      if (hidden !== undefined) {
        problems.push(
          `${where} has a field whose name holds a character that does not display (${hidden})`,
        );
        continue;
      }
      hiddenCharacters(
        held,
        where === "" ? key : `${where}.${key}`,
        problems,
        hiddenUnder(key),
      );
    }
  }
}

// A version is parsed, so nothing has checked it the way a compiler checks a module. What is
// established here is only that it has the shape the generator reads: whether a schema is a
// valid schema is Ajv's to say, and whether the operations are the configuration's is the
// check that follows. An unknown field is refused, since a misspelt one would otherwise be
// ignored and the gateway generated without it.
function shapeProblems(value: unknown): readonly string[] {
  if (!isRecord(value)) return ["must be a JSON object"];

  const problems: string[] = [];
  checkOnly(value, ["defs", "meta", "operations"], "the version", problems);
  const defs = isRecord(value.defs) ? value.defs : {};

  if (Object.hasOwn(value, "defs")) {
    checkSchemaMap(
      value.defs,
      `"defs"`,
      "defs",
      "a shared definition",
      defs,
      problems,
    );
  }

  if (Object.hasOwn(value, "meta")) {
    checkSchemaMap(
      value.meta,
      `"meta"`,
      "meta",
      "reported metadata",
      defs,
      problems,
    );
  }

  if (!isRecord(value.operations)) {
    problems.push(`"operations" must be an object of operations`);
    return problems;
  }
  checkNames(Object.keys(value.operations), "an operation", problems);

  for (const [name, operation] of Object.entries(value.operations)) {
    const where = `operations.${name}`;
    if (!isRecord(operation)) {
      problems.push(`${where} must be an object`);
      continue;
    }
    checkOnly(operation, ["input", "outcomes"], where, problems);
    checkSchemaEntry(operation.input, `${where}.input`, defs, problems);
    checkSchemaMap(
      operation.outcomes,
      `${where}.outcomes`,
      `${where}.outcomes`,
      "an outcome",
      defs,
      problems,
    );
  }

  return problems;
}

// Everything wrong with schemas that are about to become a version, or were read as one: the
// shape the generator reads, and nothing in them that does not display.
export function schemasProblems(value: unknown): readonly string[] {
  const problems = [...shapeProblems(value)];
  hiddenCharacters(value, "", problems);
  return problems;
}

// A version's text: two-space JSON and nothing a formatter decides, so the same schemas are the
// same bytes whatever is installed.
export const versionText = (schemas: unknown): string =>
  `${JSON.stringify(schemas, null, 2)}\n`;

// Whether a version reads as what it holds. A parser keeps the last of two equal keys and decodes
// an escaped name, so other text could show a reviewer one schema and hold another. A checkout may
// have rewritten the line endings, which say nothing.
const isAsWritten = (text: string, parsed: unknown): boolean =>
  text.replaceAll("\r\n", "\n") === versionText(parsed);

// One version, read from the bytes on disk each time it is asked for. Nothing is cached and
// nothing is evaluated, so a run always generates from what the file says now.
export async function readSchemas(
  gatewayDir: string,
  version: string,
): Promise<GatewaySchemas> {
  const file = path.resolve(gatewayDir, SCHEMAS_DIR, `${version}.json`);
  let text: string;
  let parsed: unknown;
  try {
    text = await readFile(file, "utf-8");
    parsed = JSON.parse(text);
  } catch (cause) {
    throw new SchemaStoreError(
      file,
      [
        `cannot be read as JSON: ${cause instanceof Error ? cause.message : String(cause)}`,
      ],
      { cause },
    );
  }

  const problems = [...schemasProblems(parsed)];
  if (!isAsWritten(text, parsed)) {
    problems.push(
      "is not as gateway-schemas writes it: a version is never written or formatted by hand",
    );
  }
  if (problems.length > 0) throw new SchemaStoreError(file, problems);
  return parsed as GatewaySchemas;
}

// One version as it was read, under the name it is kept by.
export interface SchemaVersion {
  readonly version: string;
  readonly schemas: GatewaySchemas;
}

// Every version a gateway holds, oldest first. The last is what it is generated from; the ones
// before it are what that has to remain compatible with.
export async function loadVersions(
  gatewayDir: string,
): Promise<readonly SchemaVersion[]> {
  const versions = await schemaVersions(gatewayDir);
  return Promise.all(
    versions.map(async (version) => ({
      version,
      schemas: await readSchemas(gatewayDir, version),
    })),
  );
}

// The version after the ones a gateway holds.
export const versionAfter = (versions: readonly string[]): string =>
  versionName(versions.length);

// Writes schemas as a version, in the order they were given: a version keeps the order its
// source was written in, so the contract lists an object's fields as the upstream documents
// them. Created exclusively, so a version that exists is never written over, and of two runs
// writing the same version only one can.
export async function writeVersion(
  gatewayDir: string,
  version: string,
  schemas: GatewaySchemas,
): Promise<string> {
  const dir = path.resolve(gatewayDir, SCHEMAS_DIR);
  const file = path.join(dir, `${version}.json`);
  await mkdir(dir, { recursive: true });
  try {
    await writeFile(file, versionText(schemas), { flag: "wx" });
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== "EEXIST") throw cause;
    throw new SchemaStoreError(
      file,
      ["already exists; a version is never written over"],
      { cause },
    );
  }
  return file;
}
