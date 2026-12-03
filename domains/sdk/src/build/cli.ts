// The `flex` command, run in a domain's repository. The process itself is src/bin/flex.ts, which
// runs only as built.

import { createHash } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";

import { bundleFunction } from "./bundle.ts";
import { buildDocument } from "./document.ts";
import { checkFunctionLoads } from "./load-check.ts";
import { buildVersion } from "./version.ts";
import { zipOf } from "./zip.ts";

export interface CommandOptions {
  /** The domain's repository. */
  readonly cwd: string;
  /** The SDK's module that exports `createLambdaHandler`, by its absolute path. */
  readonly handlerPath: string;
  /** The SDK's module that exports `buildOpenApiDocument`, by its absolute path. */
  readonly builderPath: string;
}

const USAGE =
  "Usage: flex build <path/to/domain.ts> [--version <MAJOR.MINOR.PATCH>]";

// The platform runs the function as `index.handler`.
const FUNCTION_FILE = "index.js";

const BUNDLE_PATH = "dist/bundle.zip";

const DOCUMENT_PATH = "dist/openapi.json";

// Beside the bundle, where a release reads the version to upload the bundle as.
const VERSION_PATH = "dist/version";

async function buildDomain(
  args: readonly string[],
  namedVersion: string | undefined,
  { cwd, handlerPath, builderPath }: CommandOptions,
): Promise<string> {
  const [domainArg, ...rest] = args;

  if (domainArg === undefined || rest.length > 0) throw new Error(USAGE);

  const fileAt = (name: string) => path.join(cwd, ...name.split("/"));

  // A build that fails leaves nothing from an earlier one to be released in its place.
  await Promise.all(
    [BUNDLE_PATH, DOCUMENT_PATH, VERSION_PATH].map((name) =>
      rm(fileAt(name), { force: true }),
    ),
  );

  const version = await buildVersion(namedVersion, cwd);

  const domainPath = path.resolve(cwd, domainArg);

  const { code, warnings } = await bundleFunction(domainPath, {
    handlerPath,
    workingDir: cwd,
  });

  await checkFunctionLoads(code);

  const document = await buildDocument(domainPath, {
    builderPath,
    workingDir: cwd,
    version,
  });

  const bundle = zipOf([{ name: FUNCTION_FILE, content: Buffer.from(code) }]);

  // Nothing is written until every step has passed, so the three are always of one build.
  await mkdir(path.dirname(fileAt(BUNDLE_PATH)), { recursive: true });
  await writeFile(fileAt(BUNDLE_PATH), bundle);
  await writeFile(fileAt(DOCUMENT_PATH), document);
  await writeFile(fileAt(VERSION_PATH), `${version}\n`);

  const sha256 = createHash("sha256").update(bundle).digest("hex");

  return [
    ...warnings,
    `${BUNDLE_PATH}: ${bundle.length} bytes, SHA-256 ${sha256}`,
    `${DOCUMENT_PATH}: ${Buffer.byteLength(document)} bytes`,
    `${VERSION_PATH}: ${version}`,
  ].join("\n");
}

/** Runs the command, and returns what it reports. */
export async function main(
  args: readonly string[],
  options: CommandOptions,
): Promise<string> {
  const { positionals, values } = parseArgs({
    args: [...args],
    options: { version: { type: "string" } },
    allowPositionals: true,
    strict: true,
  });

  const [command, ...rest] = positionals;

  if (command === "build") {
    return buildDomain(rest, values.version, options);
  }

  throw new Error(USAGE);
}
