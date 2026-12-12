import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { rolldown } from "rolldown";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { manifestPlugin, manifestText } from "./manifest.ts";

const BASE = {
  name: "@scope/a",
  version: "1.2.3",
  description: "A package.",
  peerDependencies: { zod: "^4.1.0" },
};

describe("manifestText", () => {
  it("exports each entry by name, with the index as the package itself", () => {
    const manifest = JSON.parse(
      manifestText({ ...BASE, exported: ["index", "testing", "mock"] }, []),
    ) as unknown;
    expect(manifest).toMatchObject({
      exports: {
        ".": { types: "./index.d.ts", default: "./index.js" },
        "./testing": { types: "./testing.d.ts", default: "./testing.js" },
        "./mock": { types: "./mock.d.ts", default: "./mock.js" },
      },
    });
    expect(Object.keys((manifest as { exports: object }).exports)).toEqual([
      ".",
      "./testing",
      "./mock",
    ]);
  });

  it("writes every key in order", () => {
    const text = manifestText(
      {
        ...BASE,
        exported: ["index"],
        bin: { flex: "./flex.js" },
        dependencies: { pino: "10.4.0" },
      },
      ["index.js"],
    );
    expect(Object.keys(JSON.parse(text) as object)).toEqual([
      "name",
      "version",
      "description",
      "type",
      "exports",
      "bin",
      "files",
      "sideEffects",
      "dependencies",
      "peerDependencies",
    ]);
  });

  it("leaves out bin and dependencies when they are not given", () => {
    const text = manifestText({ ...BASE, exported: ["index"] }, ["index.js"]);
    expect(Object.keys(JSON.parse(text) as object)).toEqual([
      "name",
      "version",
      "description",
      "type",
      "exports",
      "files",
      "sideEffects",
      "peerDependencies",
    ]);
  });

  it("lists the files sorted by code unit", () => {
    const text = manifestText({ ...BASE, exported: ["index"] }, [
      "index.js",
      "Zebra.js",
      "a.d.ts",
      "_shared.js",
    ]);
    expect((JSON.parse(text) as { files: string[] }).files).toEqual([
      "Zebra.js",
      "_shared.js",
      "a.d.ts",
      "index.js",
    ]);
  });

  it("is two-space JSON ending in a newline", () => {
    const text = manifestText({ ...BASE, exported: ["index"] }, []);
    expect(text).toMatch(/^\{\n {2}"name": "@scope\/a",\n/);
    expect(text.endsWith("}\n")).toBe(true);
  });
});

describe("manifestPlugin", () => {
  let directory = "";

  beforeAll(async () => {
    directory = await mkdtemp(path.join(tmpdir(), "manifest-plugin-"));
    await writeFile(path.join(directory, "index.js"), "export const a = 1;\n");
  });

  afterAll(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it("writes the manifest beside the files the build wrote, listing them", async () => {
    const manifest = { ...BASE, exported: ["index"] };
    const build = await rolldown({
      cwd: directory,
      input: { index: path.join(directory, "index.js") },
      plugins: [manifestPlugin(manifest)],
    });
    try {
      await build.write({ dir: path.join(directory, "dist") });
    } finally {
      await build.close();
    }
    expect(
      await readFile(path.join(directory, "dist", "package.json"), "utf-8"),
    ).toBe(manifestText(manifest, ["index.js"]));
  });
});
