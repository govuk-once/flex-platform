// The domain's OpenAPI document, as the build writes it. The builder is bundled with the domain's
// module and runs in a process of its own, as the function's load check does, so the function's
// bundle holds none of it.

import { realpath } from "node:fs/promises";

import { bundleEntry } from "./bundle.ts";
import { OUTPUT_FD, runInOwnProcess } from "./own-process.ts";

export interface DocumentOptions {
  /** The SDK's module that exports `buildOpenApiDocument`, by its absolute path. */
  readonly builderPath: string;
  /** The domain's repository. */
  readonly workingDir: string;
  /** The document's `info.version`. */
  readonly version: string;
}

const NOT_BUILT = "The domain's OpenAPI document could not be built";

// A configuration the document cannot describe is reported as its problems alone. Any other error
// keeps its stack. Standard error is written by its descriptor, so the process ends with all of it
// written.
const entrySource = (
  { builderPath, version }: DocumentOptions,
  domainPath: string,
) => String.raw`
import { writeSync } from "node:fs";

import { buildOpenApiDocument } from ${JSON.stringify(builderPath)};
import domain from ${JSON.stringify(domainPath)};

let document;

try {
  document = buildOpenApiDocument(domain, { version: ${JSON.stringify(version)} });
} catch (error) {
  if (error?.name !== "DomainConfigError") throw error;

  writeSync(2, error.message + "\n");
  process.exit(1);
}

writeSync(${OUTPUT_FD}, JSON.stringify(document, null, 2) + "\n");
`;

/** The document as JSON text, from the domain's module, by its absolute path. */
export async function buildDocument(
  domainPath: string,
  options: DocumentOptions,
): Promise<string> {
  // The function's bundle has already shown the bundler's warnings for the domain's modules.
  const { code } = await bundleEntry(
    entrySource(options, domainPath),
    await realpath(options.workingDir),
  );

  const document = await runInOwnProcess(code, {
    timedOut:
      "The domain's OpenAPI document was not built in the time allowed.",
    failed: NOT_BUILT,
  });

  // A module that ends the process itself as it loads, before the document is written.
  if (document === "") {
    throw new Error(
      `${NOT_BUILT}: the domain's module ended the process as it loaded.`,
    );
  }

  return document;
}
