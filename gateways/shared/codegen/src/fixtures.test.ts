import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { GatewaySchemas } from "@repo/gateway-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { compileValidators } from "./emit-validators.ts";
import { fixtureProblems, FixturesError, loadFixtures } from "./fixtures.ts";
import { FIXTURES_DIR } from "./layout.ts";

const SCHEMAS: GatewaySchemas = {
  defs: {
    Address: {
      type: "object",
      properties: { postcode: { type: "string" } },
      additionalProperties: false,
    },
  },
  meta: { requestId: { type: "string", maxLength: 8 } },
  operations: {
    getUser: {
      input: {
        type: "object",
        properties: {
          id: { type: "string" },
          address: { $ref: "Address" },
          filter: {
            allOf: [
              { type: "object", properties: { kind: { type: "string" } } },
            ],
          },
          labels: { type: "object", additionalProperties: { type: "string" } },
        },
        additionalProperties: false,
      },
      outcomes: {
        ok: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
        },
        no_content: { type: "null" },
      },
    },
    deleteUser: {
      input: { type: "object" },
      outcomes: { no_content: { type: "null" } },
    },
  },
};

const compiled = compileValidators(SCHEMAS);
const problems = (value: unknown) =>
  fixtureProblems("getUser", value, compiled);

describe("fixtureProblems", () => {
  it("accepts a default and cases that hold up against the schemas", () => {
    expect(
      problems({
        default: { outcome: "ok", data: { id: "u" }, meta: { requestId: "r" } },
        cases: [
          { when: { id: "gone" }, error: "NOT_FOUND" },
          {
            when: { address: { postcode: "SW1A" } },
            outcome: "no_content",
            data: null,
          },
          {
            when: { filter: { kind: "a" }, labels: { any: "b" } },
            error: "RATE_LIMITED",
          },
        ],
      }),
    ).toEqual([]);
  });

  it("needs a default", () => {
    expect(problems({ cases: [] })).toEqual([
      "has no default, the answer when no case matches",
    ]);
  });

  it("refuses data its outcome's schema refuses, and an outcome the operation lacks", () => {
    expect(
      problems({
        default: { outcome: "ok", data: { name: "no id" } },
        cases: [{ when: { id: "a" }, outcome: "created", data: {} }],
      }),
    ).toEqual([
      "default.data is not what outcome \"ok\" may hold: / must have required property 'id'",
      "cases[0].outcome is not one the operation declares: no_content, ok",
    ]);
  });

  it("checks data that refers to the caller as it answers any caller", () => {
    expect(
      problems({
        default: { outcome: "ok", data: { id: { $caller: "pairwiseId" } } },
        cases: [
          {
            when: { id: "a" },
            outcome: "ok",
            data: {
              id: { $caller: "pushId" },
              other: [{ $caller: "service" }],
            },
          },
        ],
      }),
    ).toEqual([]);
    // The reference stands for a string, which the schema has to take there.
    expect(
      problems({
        default: { outcome: "no_content", data: { $caller: "pairwiseId" } },
      }),
    ).toEqual([
      'default.data is not what outcome "no_content" may hold: / must be null',
    ]);
  });

  it("refuses a reference that names no claim, or holds anything else", () => {
    expect(
      problems({
        default: {
          outcome: "ok",
          data: {
            id: { $caller: "email" },
            more: [{ $caller: "pushId", fallback: "x" }],
          },
        },
      }),
    ).toEqual([
      "default.data.id.$caller is not a claim the caller token carries: pairwiseId, service, pushId",
      'default.data.more[0] refers to the caller, so it holds nothing beside "$caller"',
    ]);
  });

  it("needs data written out, even for an outcome that holds none", () => {
    expect(problems({ default: { outcome: "no_content" } })).toEqual([
      'default has no data for outcome "no_content"',
    ]);
  });

  it("takes only a code the execution step raises", () => {
    expect(
      problems({
        default: { error: "INVALID_INPUT" },
        cases: [{ when: { id: "a" }, error: "NOT_FOUND", data: {} }],
      }),
    ).toEqual([
      "default.error is not a code the execution step raises: NOT_FOUND, RATE_LIMITED, UPSTREAM_CONTRACT_VIOLATION, UPSTREAM_ERROR, UPSTREAM_REJECTED, UPSTREAM_TIMEOUT, UPSTREAM_UNAVAILABLE",
      "cases[0] has data, which an error cannot",
    ]);
  });

  it("needs exactly one of an outcome and an error", () => {
    expect(
      problems({
        default: { outcome: "ok", data: { id: "u" }, error: "NOT_FOUND" },
      }),
    ).toEqual(["default needs either an outcome or an error"]);
  });

  it("takes only meta the gateway declares, as its schema allows", () => {
    expect(
      problems({
        default: {
          outcome: "no_content",
          data: null,
          meta: { requestId: "far too long", other: "x" },
        },
      }),
    ).toEqual([
      "default.meta.requestId is not what its schema allows",
      "default.meta.other is not a name the gateway reports",
    ]);
  });

  it("refuses a case no input can reach", () => {
    expect(
      problems({
        default: { outcome: "no_content", data: null },
        cases: [
          { when: { name: "a" }, error: "NOT_FOUND" },
          { when: { address: { city: "x" } }, error: "NOT_FOUND" },
          { when: {}, error: "NOT_FOUND" },
          { error: "NOT_FOUND" },
        ],
      }),
    ).toEqual([
      "cases[0].when.name is not a field the input declares, so no input can match it",
      "cases[1].when.address.city is not a field the input declares, so no input can match it",
      "cases[2].when names no field, so it would match every input",
      "cases[3] has no when, the inputs it answers",
    ]);
  });

  it("holds each named answer to what a default is held to", () => {
    expect(
      problems({
        default: { outcome: "no_content", data: null },
        answers: {
          "mock-named": { outcome: "ok", data: { id: { $caller: "pushId" } } },
          "mock-failing": { error: "UPSTREAM_ERROR" },
        },
      }),
    ).toEqual([]);
    expect(
      problems({
        default: { outcome: "no_content", data: null },
        answers: {
          "mock-a": { outcome: "ok", data: {} },
          "mock-b": { error: "INTERNAL" },
          "mock-c": { when: { id: "a" }, error: "NOT_FOUND" },
          "mock-d": null,
          NOT_FOUND: { error: "NOT_FOUND" },
        },
      }),
    ).toEqual([
      "answers.mock-a.data is not what outcome \"ok\" may hold: / must have required property 'id'",
      "answers.mock-b.error is not a code the execution step raises: NOT_FOUND, RATE_LIMITED, UPSTREAM_CONTRACT_VIOLATION, UPSTREAM_ERROR, UPSTREAM_REJECTED, UPSTREAM_TIMEOUT, UPSTREAM_UNAVAILABLE",
      'answers.mock-c has "when", which it cannot',
      "answers.mock-d is not an object",
      'answers has "NOT_FOUND", which is not an answer\'s name: "mock-" and then lowercase words joined with hyphens',
    ]);
    expect(
      problems({
        default: { outcome: "no_content", data: null },
        answers: ["mock-a"],
      }),
    ).toEqual(["answers is not an object"]);
  });

  it("refuses a field a fixture does not have", () => {
    expect(
      problems({
        default: { outcome: "no_content", data: null, when: { id: "a" } },
        extra: true,
      }),
    ).toEqual([
      'the fixture has "extra", which it cannot',
      'default has "when", which it cannot',
    ]);
  });
});

describe("loadFixtures", () => {
  let tmp: string;

  beforeEach(async () => {
    tmp = await mkdtemp(path.join(os.tmpdir(), "fixtures-"));
    await mkdir(path.join(tmp, FIXTURES_DIR));
  });

  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  const write = (file: string, value: unknown) =>
    writeFile(
      path.join(tmp, FIXTURES_DIR, file),
      typeof value === "string" ? value : JSON.stringify(value),
    );

  it("reads one file for each operation, by its name", async () => {
    await write("getUser.json", {
      default: { outcome: "ok", data: { id: "u" } },
    });
    await write("deleteUser.json", {
      default: { outcome: "no_content", data: null },
    });

    expect(await loadFixtures(tmp, "users", compiled)).toEqual({
      deleteUser: { default: { outcome: "no_content", data: null } },
      getUser: { default: { outcome: "ok", data: { id: "u" } } },
    });
  });

  it("says everything wrong with the directory at once", async () => {
    await write("getUser.json", "{ not json");
    await write("renamedUser.json", { default: { error: "NOT_FOUND" } });
    await write("notes.txt", "");

    const load = loadFixtures(tmp, "users", compiled);

    await expect(load).rejects.toThrow(FixturesError);
    await expect(load).rejects.toThrow(
      /^Gateway "users" fixtures do not hold up:\n {2}- fixtures\/notes\.txt is not an operation's fixture, which is a file named <operation>\.json\n {2}- fixtures\/deleteUser\.json is missing: every operation needs a fixture, and `pnpm fixtures` writes one for each that has none\n {2}- fixtures\/getUser\.json cannot be read as JSON: .+\n {2}- fixtures\/renamedUser\.json is for an operation the gateway does not declare$/,
    );
  });

  it("finds every fixture missing when there is no directory", async () => {
    await rm(path.join(tmp, FIXTURES_DIR), { recursive: true });

    await expect(loadFixtures(tmp, "users", compiled)).rejects.toThrow(
      /deleteUser\.json is missing[^]*getUser\.json is missing/,
    );
  });
});
