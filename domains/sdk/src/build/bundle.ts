// A domain's function as one CommonJS file. The entry point is written in memory, so a domain's
// repository holds nothing generated.

import { realpath } from "node:fs/promises";
import path from "node:path";

import type { Plugin } from "esbuild";
import { build, formatMessages } from "esbuild";

export interface BundleOptions {
  /** The SDK's module that exports `createLambdaHandler`, by its absolute path. */
  readonly handlerPath: string;
  /** The domain's repository. */
  readonly workingDir: string;
}

export interface FunctionBundle {
  readonly code: string;
  /** The bundler's warnings, as text to show. */
  readonly warnings: readonly string[];
}

const GATEWAY_CLIENT = /^@govuk-once\/flex-gateway-client(?:\/.*)?$/;

// `bundler.resolve` runs this plugin's callback again. This marks that call, so it passes through.
const NESTED_RESOLVE = Symbol("nested resolve");

const entrySource = (domainPath: string, handlerPath: string) => `
import { createLambdaHandler } from ${JSON.stringify(handlerPath)};
import domain from ${JSON.stringify(domainPath)};

export const handler = createLambdaHandler(domain);
`;

// The client's entries share a directory, so two directories are two copies.
function recordGatewayClientCopies(directories: Set<string>): Plugin {
  return {
    name: "record-gateway-client-copies",
    setup(bundler) {
      bundler.onResolve(
        { filter: GATEWAY_CLIENT },
        async ({ path: specifier, kind, importer, resolveDir, pluginData }) => {
          if (pluginData === NESTED_RESOLVE) return undefined;

          const resolved = await bundler.resolve(specifier, {
            kind,
            importer,
            resolveDir,
            pluginData: NESTED_RESOLVE,
          });

          if (resolved.errors.length === 0) {
            directories.add(path.dirname(resolved.path));
          }

          return undefined;
        },
      );
    },
  };
}

/** The domain's `index.js`, from the domain's module, by its absolute path. */
export async function bundleFunction(
  domainPath: string,
  { handlerPath, workingDir }: BundleOptions,
): Promise<FunctionBundle> {
  // esbuild names modules by their real paths, so the working directory must be one too.
  const root = await realpath(workingDir);

  const clientDirectories = new Set<string>();

  const result = await build({
    stdin: {
      contents: entrySource(domainPath, handlerPath),
      resolveDir: root,
      sourcefile: "index.js",
      loader: "js",
    },
    // Module names are relative to it, so the bundle does not depend on where it was built.
    absWorkingDir: root,
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    target: "node26",
    logLevel: "silent",
    plugins: [recordGatewayClientCopies(clientDirectories)],
  });

  // The SDK sets the caller context in its own copy, and a call through another finds none.
  if (clientDirectories.size > 1) {
    const copies = [...clientDirectories]
      .map((directory) => path.relative(root, directory))
      .join(", ");

    throw new Error(
      `The gateway client is installed more than once, at ${copies}. Gateway calls need one copy: install a version that the SDK and every gateway's client accept.`,
    );
  }

  const [output] = result.outputFiles;

  if (output === undefined) throw new Error("The bundle has no output");

  const warnings = await formatMessages(result.warnings, { kind: "warning" });

  return { code: output.text, warnings };
}
