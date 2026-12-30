import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { rolldown } from "rolldown";
import { afterAll, beforeAll, expect, it } from "vitest";

import { bundledPackages } from "./bundled-packages.ts";

let root: string;

const FILES = {
  "package.json": '{ "name": "@scope/a" }',
  "src/index.js":
    'import { b } from "b/esm"; import { c } from "c"; console.log(b(), c);',
  "node_modules/b/package.json":
    '{ "name": "b", "exports": { "./esm": "./esm/index.js" } }',
  // As a library that ships both module systems does.
  "node_modules/b/esm/package.json": '{ "type": "module" }',
  "node_modules/b/esm/index.js": "export function b() { return Date.now(); }",
  "node_modules/c/package.json": '{ "name": "c", "main": "index.js" }',
  "node_modules/c/index.js": "export const c = 2;",
};

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "bundled-packages-"));
  for (const [name, text] of Object.entries(FILES)) {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await writeFile(path.join(root, name), text);
  }
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

it("names each package a build bundled a module of, and none it left as an import", async () => {
  const build = await rolldown({
    input: path.join(root, "src/index.js"),
    external: ["c"],
  });
  try {
    expect(bundledPackages(await build.generate())).toEqual(["@scope/a", "b"]);
  } finally {
    await build.close();
  }
});
