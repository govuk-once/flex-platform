import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { validate } from "@scalar/openapi-parser";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { main } from "./cli.ts";

const ROOT = path.join(import.meta.dirname, "..", "..");

const HANDLER_PATH = path.join(ROOT, "src", "lambda", "handler.ts");

const BUILDER_PATH = path.join(ROOT, "src", "openapi", "document.ts");

const DOMAIN_PATH = path.join(ROOT, "test", "fixtures", "domain.ts");

const USAGE =
  "Usage: flex build <path/to/domain.ts> [--version <MAJOR.MINOR.PATCH>]";

const OUTPUTS = ["bundle.zip", "openapi.json", "version"];

let repo: string;

beforeEach(async () => {
  repo = await mkdtemp(path.join(tmpdir(), "flex-cli-"));

  await writeFile(
    path.join(repo, "package.json"),
    JSON.stringify({ name: "domain-a", version: "1.4.2" }),
  );
});

afterEach(async () => {
  await rm(repo, { recursive: true, force: true });
});

const run = (...args: string[]) =>
  main(args, {
    cwd: repo,
    handlerPath: HANDLER_PATH,
    builderPath: BUILDER_PATH,
  });

const readBundle = () => readFile(path.join(repo, "dist", "bundle.zip"));

const readOutput = (name: string) =>
  readFile(path.join(repo, "dist", name), "utf-8");

// The files a build left, none of them when there is no dist/ at all.
const outputs = () => readdir(path.join(repo, "dist")).catch(() => []);

// A domain's module in the repository, by its path.
async function domainModule(source: string): Promise<string> {
  const domainPath = path.join(repo, "domain.js");

  await writeFile(domainPath, source);

  return domainPath;
}

describe("flex build", () => {
  it("writes the domain's function to dist/bundle.zip, and reports its size and hash", async () => {
    const report = await run("build", path.relative(repo, DOMAIN_PATH));

    const bundle = await readBundle();

    const sha256 = createHash("sha256").update(bundle).digest("hex");

    const document = await readFile(path.join(repo, "dist", "openapi.json"));

    expect(report).toBe(
      [
        `dist/bundle.zip: ${bundle.length} bytes, SHA-256 ${sha256}`,
        `dist/openapi.json: ${document.length} bytes`,
        "dist/version: 1.4.2",
      ].join("\n"),
    );
    expect(await outputs()).toEqual(OUTPUTS);
  });

  it("writes the domain's OpenAPI document to dist/openapi.json, the same every time", async () => {
    await run("build", DOMAIN_PATH);

    const text = await readOutput("openapi.json");

    const document = JSON.parse(text) as {
      info: unknown;
      paths: Record<string, unknown>;
    };

    expect((await validate(document)).errors).toEqual([]);
    expect(document.info).toEqual({
      title: "domain-a",
      version: "1.4.2",
      description: "Domain for my todos",
    });
    expect(Object.keys(document.paths)).toEqual([
      "/v1/todos",
      "/v1/todos/{id}",
    ]);
    expect(text).toBe(`${JSON.stringify(document, null, 2)}\n`);

    await run("build", DOMAIN_PATH);

    expect(await readOutput("openapi.json")).toBe(text);
  });

  it("writes package.json's version beside the bundle, and into the document", async () => {
    await run("build", DOMAIN_PATH);

    expect(await readOutput("version")).toBe("1.4.2\n");
    expect(await readOutput("openapi.json")).toContain('"version": "1.4.2"');
  });

  it("builds as the version the command names, whatever package.json holds", async () => {
    const zip = async (...args: string[]) => {
      await run("build", DOMAIN_PATH, ...args);

      return readBundle();
    };

    const built = await zip();

    // The version is beside the bundle, not in it, so the same code is the same bytes.
    expect(await zip("--version", "2.0.0")).toEqual(built);
    expect(await readOutput("version")).toBe("2.0.0\n");
    expect(await readOutput("openapi.json")).toContain('"version": "2.0.0"');

    await rm(path.join(repo, "package.json"));

    await expect(zip("--version=2.0.1")).resolves.toEqual(built);
    expect(await readOutput("version")).toBe("2.0.1\n");
  });

  it("reports the bundler's warnings once, before the bundle", async () => {
    const domainPath = await domainModule(
      `import domain from ${JSON.stringify(DOMAIN_PATH)};\nvoid import.meta.url;\nexport default domain;\n`,
    );

    const report = await run("build", domainPath);

    expect(report).toMatch(
      /"import\.meta" is not available[\s\S]*\ndist\/bundle\.zip: \d+ bytes/,
    );
    expect(report.match(/"import\.meta" is not available/g)).toHaveLength(1);
  });

  it("fails for a configuration the SDK refuses, leaving nothing, not even an earlier build's", async () => {
    await run("build", DOMAIN_PATH);

    const domainPath = await domainModule(
      'export default { name: "Domain_A", routes: {} };\n',
    );

    await expect(run("build", domainPath)).rejects.toThrow(
      "The domain's function failed to load:",
    );

    expect(await outputs()).toEqual([]);
  });

  // The function serves a response that holds a date. Only the document cannot describe one.
  it("fails for a schema the document cannot describe, with its problems alone, leaving nothing", async () => {
    await run("build", DOMAIN_PATH);

    const domainPath = await domainModule(`
import { z } from ${JSON.stringify(path.join(ROOT, "node_modules", "zod", "index.js"))};

export default {
  name: "domain-a",
  routes: {
    "GET /v1/todos": {
      handler: () => undefined,
      responses: { 200: z.strictObject({ at: z.date() }) },
    },
  },
};
`);

    await expect(run("build", domainPath)).rejects.toThrow(
      /^The domain's OpenAPI document could not be built:\nThe domain's configuration is not valid:\n {2}- routes\["GET \/v1\/todos"\]\.responses\[200\]: not describable as JSON Schema[^\n]*$/,
    );

    expect(await outputs()).toEqual([]);
  });

  it.each([
    {
      version: "a version the command names",
      args: ["--version", "1.4.2-rc.1"],
      manifest: '{ "version": "1.4.2" }',
      refusal:
        "--version must be MAJOR.MINOR.PATCH, such as 1.4.2, and nothing more",
    },
    {
      version: "package.json's version",
      args: [],
      manifest: '{ "version": "v1.4.2" }',
      refusal: "package.json's version must be MAJOR.MINOR.PATCH",
    },
  ])(
    "fails for $version that is not one, leaving nothing",
    async ({ args, manifest, refusal }) => {
      await run("build", DOMAIN_PATH);

      await writeFile(path.join(repo, "package.json"), manifest);

      await expect(run("build", DOMAIN_PATH, ...args)).rejects.toThrow(refusal);

      expect(await outputs()).toEqual([]);
    },
  );

  it.each([
    { args: [], refusal: USAGE },
    { args: ["build"], refusal: USAGE },
    { args: ["deploy", "domain.ts"], refusal: USAGE },
    { args: ["build", "domain.ts", "other.ts"], refusal: USAGE },
    { args: ["build", "domain.ts", "--out", "x"], refusal: "--out" },
    { args: ["build", "domain.ts", "--version"], refusal: "--version" },
  ])("refuses $args", async ({ args, refusal }) => {
    await expect(run(...args)).rejects.toThrow(refusal);
  });
});
