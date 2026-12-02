import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { main } from "./cli.ts";

const ROOT = path.join(import.meta.dirname, "..", "..");

const HANDLER_PATH = path.join(ROOT, "src", "lambda", "handler.ts");

const DOMAIN_PATH = path.join(ROOT, "test", "fixtures", "domain.ts");

const USAGE = "Usage: flex build <path/to/domain.ts>";

let repo: string;

beforeEach(async () => {
  repo = await mkdtemp(path.join(tmpdir(), "flex-cli-"));
});

afterEach(async () => {
  await rm(repo, { recursive: true, force: true });
});

const run = (...args: string[]) =>
  main(args, { cwd: repo, handlerPath: HANDLER_PATH });

const readBundle = () => readFile(path.join(repo, "dist", "bundle.zip"));

describe("flex build", () => {
  it("writes the domain's function to dist/bundle.zip, and reports its size and hash", async () => {
    const report = await run("build", path.relative(repo, DOMAIN_PATH));

    const bundle = await readBundle();

    const sha256 = createHash("sha256").update(bundle).digest("hex");

    expect(report).toBe(
      `dist/bundle.zip: ${bundle.length} bytes, SHA-256 ${sha256}`,
    );
  });

  it("reports the bundler's warnings before the bundle", async () => {
    const domainPath = path.join(repo, "domain.js");

    await writeFile(
      domainPath,
      `import domain from ${JSON.stringify(DOMAIN_PATH)};\nvoid import.meta.url;\nexport default domain;\n`,
    );

    const report = await run("build", domainPath);

    expect(report).toMatch(
      /"import\.meta" is not available[\s\S]*\ndist\/bundle\.zip: \d+ bytes/,
    );
  });

  it("fails for a configuration the SDK refuses, leaving no zip, not even an earlier build's", async () => {
    await run("build", DOMAIN_PATH);

    const domainPath = path.join(repo, "domain.js");

    await writeFile(
      domainPath,
      'export default { name: "Domain_A", routes: {} };\n',
    );

    await expect(run("build", domainPath)).rejects.toThrow(
      "The domain's function failed to load:",
    );

    await expect(readBundle()).rejects.toThrow("ENOENT");
  });

  it.each([
    { args: [], refusal: USAGE },
    { args: ["build"], refusal: USAGE },
    { args: ["deploy", "domain.ts"], refusal: USAGE },
    { args: ["build", "domain.ts", "other.ts"], refusal: USAGE },
    { args: ["build", "domain.ts", "--out", "x"], refusal: "--out" },
  ])("refuses $args", async ({ args, refusal }) => {
    await expect(run(...args)).rejects.toThrow(refusal);
  });
});
