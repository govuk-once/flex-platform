// The `flex` command, run in a domain's repository. The process itself is src/bin/flex.ts, which
// runs only as built.

import { createHash } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";

import { bundleFunction } from "./bundle.ts";
import { checkFunctionLoads } from "./load-check.ts";
import { zipOf } from "./zip.ts";

export interface CommandOptions {
  /** The domain's repository. */
  readonly cwd: string;
  /** The SDK's module that exports `createLambdaHandler`, by its absolute path. */
  readonly handlerPath: string;
}

const USAGE = "Usage: flex build <path/to/domain.ts>";

// The platform runs the function as `index.handler`.
const FUNCTION_FILE = "index.js";

const BUNDLE_PATH = "dist/bundle.zip";

async function buildDomainBundle(
  args: readonly string[],
  { cwd, handlerPath }: CommandOptions,
): Promise<string> {
  const [domainPath, ...rest] = args;

  if (domainPath === undefined || rest.length > 0) throw new Error(USAGE);

  const file = path.join(cwd, ...BUNDLE_PATH.split("/"));

  // A build that fails leaves no zip from an earlier one to be uploaded in its place.
  await rm(file, { force: true });

  const { code, warnings } = await bundleFunction(
    path.resolve(cwd, domainPath),
    { handlerPath, workingDir: cwd },
  );

  await checkFunctionLoads(code);

  const bundle = zipOf([{ name: FUNCTION_FILE, content: Buffer.from(code) }]);

  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, bundle);

  const sha256 = createHash("sha256").update(bundle).digest("hex");

  return [
    ...warnings,
    `${BUNDLE_PATH}: ${bundle.length} bytes, SHA-256 ${sha256}`,
  ].join("\n");
}

/** Runs the command, and returns what it reports. */
export async function main(
  args: readonly string[],
  options: CommandOptions,
): Promise<string> {
  const { positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: true,
  });

  const [command, ...rest] = positionals;

  if (command === "build") {
    return buildDomainBundle(rest, options);
  }

  throw new Error(USAGE);
}
