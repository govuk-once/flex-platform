import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import type { GatewaySchemas } from "@repo/gateway-core";
import { isRecord } from "@repo/utils/is-record";
import { ownValue } from "@repo/utils/own-value";
import { sortedNames } from "@repo/utils/sorted-names";
import { generate } from "json-schema-faker";

import {
  type CompiledValidators,
  compileValidators,
} from "./emit-validators.ts";
import { fixtureNames, fixturePath, readFixtureFile } from "./fixtures.ts";
import { FIXTURES_DIR } from "./layout.ts";
import { ProblemsError } from "./problems-error.ts";
import { loadVersions, SchemaStoreError } from "./schema-store.ts";

// Writes a fixture for each operation that has none, so a gateway's mock can answer every
// operation from the start. The data is generated from the latest schemas and is plainly
// synthetic: the people who know the upstream edit it into what the upstream would say, and add
// the cases. So this never runs during generation, and never writes over a fixture unless asked
// to, by name, which replaces that fixture's default and keeps its cases.

export interface WrittenFixture {
  readonly operation: string;
  readonly outcome: string;
  // Why the generated data fails its outcome's schema, if it does. It is written anyway, for a
  // person to finish: generation refuses it until they have.
  readonly invalid?: string;
}

export interface FixturesReport {
  readonly written: readonly WrittenFixture[];
  readonly kept: readonly string[];
}

export interface WriteFixturesOptions {
  /** Operations whose default is generated again, though they have a fixture. */
  readonly operations?: readonly string[];
}

// The same operation and outcome always seed the same data, so a run over unchanged schemas
// writes the same files, and a diff shows only what changed.
const seedFor = (operation: string, outcome: string): number =>
  createHash("sha256")
    .update(`${operation}\0${outcome}`)
    .digest()
    .readUInt32BE(0);

export async function writeFixtures(
  gatewayDir: string,
  { operations = [] }: WriteFixturesOptions = {},
): Promise<FixturesReport> {
  const dir = path.resolve(gatewayDir);
  const latest = (await loadVersions(dir)).at(-1);
  if (latest === undefined) {
    throw new SchemaStoreError(dir, ["holds no versions"]);
  }
  const { schemas } = latest;
  const compiled = compileValidators(schemas);
  const declared = sortedNames(Object.keys(schemas.operations));
  const unknown = operations.filter(
    (operation) => !Object.hasOwn(schemas.operations, operation),
  );
  if (unknown.length > 0) {
    throw new ProblemsError(
      "Cannot write fixtures for operations the gateway does not declare:",
      unknown.map((operation) => JSON.stringify(operation)),
    );
  }
  const again = new Set(operations);
  const held = new Set((await fixtureNames(dir)).names);
  await mkdir(path.join(dir, FIXTURES_DIR), { recursive: true });

  const kept = declared.filter(
    (operation) => held.has(operation) && !again.has(operation),
  );
  // Each operation's data is seeded on its own, so writing them at once writes the same files.
  const written = await Promise.all(
    declared
      .filter((operation) => !kept.includes(operation))
      .map((operation) =>
        writeFixture(dir, operation, {
          schemas,
          compiled,
          hasFixture: held.has(operation),
        }),
      ),
  );

  return { written, kept };
}

async function writeFixture(
  dir: string,
  operation: string,
  {
    schemas,
    compiled,
    hasFixture,
  }: {
    readonly schemas: GatewaySchemas;
    readonly compiled: CompiledValidators;
    readonly hasFixture: boolean;
  },
): Promise<WrittenFixture> {
  const defs = schemas.defs ?? {};
  // The first outcome the version lists, which keeps the order its source gave. For an
  // upstream's description that is usually the success.
  const [first] = Object.entries(schemas.operations[operation]?.outcomes ?? {});
  if (first === undefined) {
    throw new ProblemsError(`Cannot write a fixture for "${operation}":`, [
      "it declares no outcome",
    ]);
  }
  const [outcome, schema] = first;

  const data = await generate(schema, {
    seed: seedFor(operation, outcome),
    // Every field the schema declares, so the fixture shows its whole shape and a person
    // deletes what they do not want rather than finding what is missing.
    alwaysFakeOptionals: true,
    // References name a definition by its key, as the validators register them.
    refResolver: (ref) => {
      const def = ownValue(defs, ref);
      if (def === undefined) {
        throw new Error(`No definition named ${JSON.stringify(ref)}`);
      }
      return def;
    },
  });

  // A fixture written before keeps everything but its default: its cases are a person's work.
  const before = hasFixture ? await readFixtureFile(dir, operation) : {};
  if (!isRecord(before)) {
    throw new ProblemsError(`Cannot write ${fixturePath(operation)}:`, [
      "what it holds is not an object, so its cases cannot be kept",
    ]);
  }
  const fixture = { ...before, default: { outcome, data } };
  await writeFile(
    path.join(dir, fixturePath(operation)),
    `${JSON.stringify(fixture, null, 2)}\n`,
  );

  const validate = compiled.outcome(operation, outcome);
  return validate(data)
    ? { operation, outcome }
    : {
        operation,
        outcome,
        invalid: (validate.errors ?? [])
          .map(
            (error) =>
              `${error.instancePath || "/"} ${error.message ?? "is invalid"}`,
          )
          .join("; "),
      };
}

export function formatFixturesReport(report: FixturesReport): string {
  const lines = report.written.map(({ operation, outcome, invalid }) =>
    invalid === undefined
      ? `Wrote ${fixturePath(operation)}, answering "${outcome}" with generated data.`
      : `Wrote ${fixturePath(operation)}, answering "${outcome}" with generated data that its schema refuses (${invalid}). Edit it before generating the gateway.`,
  );
  if (report.kept.length > 0) {
    lines.push(
      `Kept ${report.kept.length} fixture${report.kept.length === 1 ? "" : "s"} already written.`,
    );
  }
  if (report.written.length > 0) {
    lines.push(
      "Generated data has the right shape, but not realistic values: edit it into what the upstream would answer.",
    );
  }
  return lines.join("\n");
}
