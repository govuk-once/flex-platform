import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { buildDocument } from "./document.ts";

const ROOT = path.join(import.meta.dirname, "..", "..");

const BUILDER_PATH = path.join(ROOT, "src", "openapi", "document.ts");

const DOMAIN_PATH = path.join(ROOT, "test", "fixtures", "domain.ts");

let repo: string;

beforeEach(async () => {
  repo = await mkdtemp(path.join(tmpdir(), "flex-document-"));
});

afterEach(async () => {
  await rm(repo, { recursive: true, force: true });
});

const build = (domainPath: string, builderPath = BUILDER_PATH) =>
  buildDocument(domainPath, {
    builderPath,
    workingDir: repo,
    version: "1.4.2",
  });

// Writes a module into the repository, and returns its path.
async function moduleOf(name: string, source: string): Promise<string> {
  const file = path.join(repo, name);

  await writeFile(file, source);

  return file;
}

describe("buildDocument", () => {
  it("returns the domain's document as JSON, with the version it was given", async () => {
    const document = JSON.parse(await build(DOMAIN_PATH)) as unknown;

    expect(document).toMatchObject({
      openapi: "3.1.0",
      info: { title: "domain-a", version: "1.4.2" },
    });
  });

  it("builds the document of a domain that prints as it loads", async () => {
    const domainPath = await moduleOf(
      "domain.js",
      `import domain from ${JSON.stringify(DOMAIN_PATH)};\nconsole.log("loading");\nexport default domain;\n`,
    );

    expect(await build(domainPath)).toMatch(/^\{\n {2}"openapi": "3\.1\.0",/);
  });

  it("fails with the problems alone for a configuration the SDK refuses", async () => {
    const domainPath = await moduleOf(
      "domain.js",
      'export default { name: "Domain_A", routes: {} };\n',
    );

    await expect(build(domainPath)).rejects.toThrow(
      /^The domain's OpenAPI document could not be built:\nThe domain's configuration is not valid:\n {2}- name: [^\n]*\n {2}- routes: [^\n]*$/,
    );
  });

  it("fails with the stack of any other error", async () => {
    const builderPath = await moduleOf(
      "builder.js",
      'export function buildOpenApiDocument() {\n  throw new TypeError("a bug");\n}\n',
    );

    await expect(build(DOMAIN_PATH, builderPath)).rejects.toThrow(
      /^The domain's OpenAPI document could not be built:\n[\s\S]*TypeError: a bug\n\s+at buildOpenApiDocument/,
    );
  });

  it("fails for a module that ends the process as it loads, with no document written", async () => {
    const domainPath = await moduleOf(
      "domain.js",
      "process.exit(0);\nexport default {};\n",
    );

    await expect(build(domainPath)).rejects.toThrow(
      "The domain's OpenAPI document could not be built: the domain's module ended the process as it loaded.",
    );
  });
});
