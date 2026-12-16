import { readdirSync, readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { INPUTS, PLAN_INPUTS } from "../src/inputs.js";
import { PLAN_OUTPUTS } from "../src/plan-run.js";
import { OUTPUTS } from "../src/run.js";

const read = (file: string) =>
  readFileSync(new URL(`../${file}`, import.meta.url), "utf8");

const SOURCES = readdirSync(new URL("../src/", import.meta.url));

// The names declared under a top-level key of an action's file, such as `inputs`: each is a line
// indented once and ending in a colon.
function declared(file: string, section: string): string[] {
  const lines = read(file).split("\n");
  const start = lines.indexOf(`${section}:`);
  expect(start).toBeGreaterThan(-1);
  const end = lines.findIndex(
    (line, index) => index > start && /^\S/.test(line),
  );
  return lines
    .slice(start + 1, end === -1 ? undefined : end)
    .flatMap((line) => /^ {2}([\w-]+):/.exec(line)?.[1] ?? []);
}

// The runner downloads the repository and runs the action's entry point as it is. It installs
// nothing, and builds nothing.
describe("the action", () => {
  it("installs nothing", () => {
    const manifest: unknown = JSON.parse(read("package.json"));

    expect(manifest).not.toHaveProperty("dependencies");
    expect(manifest).not.toHaveProperty("optionalDependencies");
    expect(manifest).not.toHaveProperty("peerDependencies");
    // What tells Node its `.js` files are modules.
    expect(manifest).toHaveProperty("type", "module");
  });

  it("is JavaScript, and imports only Node's own modules and its own files", () => {
    expect(SOURCES.filter((file) => !file.endsWith(".js"))).toEqual([]);

    const imported = SOURCES.flatMap((file) =>
      [...read(`src/${file}`).matchAll(/\bfrom\s+"([^"]+)"/g)].map(
        ([, specifier]) => specifier,
      ),
    );
    expect(imported).not.toHaveLength(0);
    expect(
      imported.filter(
        (specifier) =>
          !/^node:[a-z/]+$/.test(specifier ?? "") &&
          !SOURCES.some((file) => specifier === `./${file}`),
      ),
    ).toEqual([]);
  });

  it("imports nothing as it runs", () => {
    for (const file of SOURCES) {
      expect(read(`src/${file}`)).not.toMatch(/\bimport\s*\(|\brequire\s*\(/);
    }
  });

  it("starts at the entry point action.yml names, on the runner's own Node", () => {
    const action = read("action.yml");

    expect(action).toMatch(/^ {2}using: node24$/m);
    expect(action).toMatch(/^ {2}main: src\/main\.js$/m);
    expect(SOURCES).toContain("main.js");
  });

  it("declares the inputs it reads and the outputs it writes", () => {
    expect(declared("action.yml", "inputs")).toEqual([...INPUTS]);
    expect(declared("action.yml", "outputs")).toEqual([...OUTPUTS]);
  });
});

// A second action in the same package, in a folder of its own, so that it shares the first's
// sources. Its entry point is named from that folder.
describe("the plan action", () => {
  it("starts at the entry point plan/action.yml names, on the runner's own Node", () => {
    const action = read("plan/action.yml");

    expect(action).toMatch(/^ {2}using: node24$/m);
    expect(action).toMatch(/^ {2}main: \.\.\/src\/plan-main\.js$/m);
    expect(SOURCES).toContain("plan-main.js");
  });

  it("declares the inputs it reads and the outputs it writes", () => {
    expect(declared("plan/action.yml", "inputs")).toEqual([...PLAN_INPUTS]);
    expect(declared("plan/action.yml", "outputs")).toEqual([...PLAN_OUTPUTS]);
  });

  // The job's token names no environment, so the workflow says which to ask about. A release
  // takes none: it can't ask for an environment its token doesn't name.
  it("is the only action that takes an environment", () => {
    expect(declared("plan/action.yml", "inputs")).toContain("environment");
    expect(declared("action.yml", "inputs")).not.toContain("environment");
  });
});
