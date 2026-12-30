import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { GatewaySchemas } from "@repo/gateway-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { compileValidators } from "./emit-validators.ts";
import { loadFixtures } from "./fixtures.ts";
import { main } from "./fixtures-cli.ts";
import { FIXTURES_DIR, SCHEMAS_DIR } from "./layout.ts";
import { versionText } from "./schema-store.ts";
import { formatFixturesReport, writeFixtures } from "./write-fixtures.ts";

const SCHEMAS: GatewaySchemas = {
  defs: {
    Topic: {
      type: "object",
      properties: { id: { type: "string" }, title: { type: "string" } },
      required: ["id"],
      additionalProperties: false,
    },
  },
  operations: {
    getTopics: {
      input: { type: "object" },
      outcomes: {
        ok: {
          type: "object",
          properties: {
            topics: { type: "array", items: { $ref: "Topic" } },
            updatedAt: { type: "string" },
          },
          required: ["topics"],
        },
        no_content: { type: "null" },
      },
    },
    deleteTopics: {
      input: { type: "object" },
      outcomes: { no_content: { type: "null" } },
    },
  },
};

describe("writeFixtures", () => {
  let tmp: string;

  beforeEach(async () => {
    tmp = await mkdtemp(path.join(os.tmpdir(), "write-fixtures-"));
    await mkdir(path.join(tmp, SCHEMAS_DIR));
    await writeFile(
      path.join(tmp, SCHEMAS_DIR, "0001.json"),
      versionText(SCHEMAS),
    );
  });

  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  const fixture = async (operation: string): Promise<unknown> =>
    JSON.parse(
      await readFile(
        path.join(tmp, FIXTURES_DIR, `${operation}.json`),
        "utf-8",
      ),
    );

  it("writes a default for each operation, from its first outcome, that generation accepts", async () => {
    const report = await writeFixtures(tmp);

    expect(report).toEqual({
      written: [
        { operation: "deleteTopics", outcome: "no_content" },
        { operation: "getTopics", outcome: "ok" },
      ],
      kept: [],
    });
    expect(await fixture("deleteTopics")).toEqual({
      default: { outcome: "no_content", data: null },
    });
    // Every field the schema declares, optional ones included, with a definition followed.
    expect(await fixture("getTopics")).toMatchObject({
      default: {
        outcome: "ok",
        data: {
          topics: expect.arrayContaining([
            {
              id: expect.any(String) as unknown,
              title: expect.any(String) as unknown,
            },
          ]) as unknown,
          updatedAt: expect.any(String) as unknown,
        },
      },
    });
    await expect(
      loadFixtures(tmp, "topics", compileValidators(SCHEMAS)),
    ).resolves.toHaveProperty("getTopics");
  });

  it("writes the same data from the same schemas", async () => {
    await writeFixtures(tmp);
    const first = await fixture("getTopics");
    await rm(path.join(tmp, FIXTURES_DIR), { recursive: true });
    await writeFixtures(tmp);

    expect(await fixture("getTopics")).toEqual(first);
  });

  it("keeps a fixture already written", async () => {
    const written = {
      default: { outcome: "ok", data: { topics: [] } },
      cases: [{ when: { id: "x" }, error: "NOT_FOUND" }],
    };
    await mkdir(path.join(tmp, FIXTURES_DIR));
    await writeFile(
      path.join(tmp, FIXTURES_DIR, "getTopics.json"),
      JSON.stringify(written),
    );

    const report = await writeFixtures(tmp);

    expect(report.kept).toEqual(["getTopics"]);
    expect(await fixture("getTopics")).toEqual(written);
  });

  it("writes a named operation's default again, and keeps its cases", async () => {
    const cases = [{ when: { id: "x" }, error: "NOT_FOUND" }];
    await mkdir(path.join(tmp, FIXTURES_DIR));
    await writeFile(
      path.join(tmp, FIXTURES_DIR, "getTopics.json"),
      JSON.stringify({ default: { error: "NOT_FOUND" }, cases }),
    );

    await writeFixtures(tmp, { operations: ["getTopics"] });

    expect(await fixture("getTopics")).toMatchObject({
      default: { outcome: "ok" },
      cases,
    });
  });

  it("refuses an operation the gateway does not declare, before writing anything", async () => {
    await expect(
      writeFixtures(tmp, { operations: ["getTopic"] }),
    ).rejects.toThrow(
      /operations the gateway does not declare:\n {2}- "getTopic"/,
    );
    await expect(fixture("getTopics")).rejects.toThrow();
  });

  it("says what it wrote, and what generation will refuse", () => {
    expect(
      formatFixturesReport({
        written: [
          { operation: "getTopics", outcome: "ok" },
          { operation: "getUser", outcome: "ok", invalid: "/id must match" },
        ],
        kept: ["deleteTopics"],
      }),
    ).toBe(
      [
        'Wrote fixtures/getTopics.json, answering "ok" with generated data.',
        'Wrote fixtures/getUser.json, answering "ok" with generated data that its schema refuses (/id must match). Edit it before generating the gateway.',
        "Kept 1 fixture already written.",
        "Generated data has the right shape, but not realistic values: edit it into what the upstream would answer.",
      ].join("\n"),
    );
  });

  it("is run by the command, which names operations with --operation", async () => {
    const printed: string[] = [];
    await writeFixtures(tmp);
    const before = await fixture("deleteTopics");

    expect(
      await main(tmp, ["--operation", "getTopics"], (text) =>
        printed.push(text),
      ),
    ).toBe(true);
    expect(printed).toEqual([
      [
        'Wrote fixtures/getTopics.json, answering "ok" with generated data.',
        "Kept 1 fixture already written.",
        "Generated data has the right shape, but not realistic values: edit it into what the upstream would answer.",
      ].join("\n"),
    ]);
    expect(await fixture("deleteTopics")).toEqual(before);
    await expect(main(tmp, ["getTopics"])).rejects.toThrow();
  });
});
