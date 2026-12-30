import { realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { assertGatewayId } from "@repo/gateway-core";
import esbuild from "esbuild";

import {
  BUNDLE_MODULE,
  CONFIG_MODULE,
  ENTRY_MODULE,
  VALIDATORS_DIR,
  VALIDATORS_MODULE,
} from "./layout.ts";
import { formatSource, HEADER, writeGenerated } from "./output.ts";

// What makes a gateway runnable. Nothing in it is specific to a driver or a transport: the
// driver arrives as part of the configuration and builds its own executor, and the validators
// are keyed by the configuration's operations, so this module is the same for every gateway.

const entryModule = (id: string) => `
// Entry point for gateway ${JSON.stringify(id)}. The platform calls the handler; nothing else is
// exported.
import {
  createHandler,
  createLogger,
  createStartupLog,
  createStartupLogger,
  logCacheLoadsTo,
  readCallerTokenVerifier,
  readEnvironment,
  readUpstreamOptions,
  verifyingMockChoice,
} from "@repo/gateway-runtime";

import config from "${CONFIG_MODULE}";
import { meta, validators } from "./${VALIDATORS_DIR}/${VALIDATORS_MODULE}";

// Built while this module loads, which is the platform's initialisation phase: the operations
// compile and the driver retrieves and validates the gateway secret once, before any request
// rather than during the first one. FLEX_ENVIRONMENT, AWS_LAMBDA_FUNCTION_VERSION,
// FLEX_UPSTREAM_TARGET, FLEX_UPSTREAM_SECRET_ARN and the caller token's
// FLEX_CALLER_TOKEN_KEYS_TABLE, FLEX_CALLER_TOKEN_KEYS_ENDPOINT and FLEX_CALLER_TOKEN_AUDIENCE are
// read here and nowhere else.
const { environment, functionVersion } = readEnvironment();
const startup = createStartupLogger(config.id, { environment, functionVersion });
// The driver's read of the secret, as it starts, is logged as the startup's.
const execute = await logCacheLoadsTo(startup, () =>
  config.driver.createExecutor(config, {
    ...readUpstreamOptions(),
    log: createStartupLog(startup),
  }),
);
const gateway = createHandler(config, {
  validators,
  meta,
  execute,
  // A test user who chose the gateway's mock is refused, rather than answered by the upstream.
  verifyCallerToken: verifyingMockChoice(
    readCallerTokenVerifier(),
    config.id,
    "gateway",
  ),
  logger: createLogger(config.id, environment),
});

// What varies per invocation, as the platform reports it: the deadline, what the caller sent
// beside the event, and Lambda's IDs for the invocation and the function's version.
export const handler = (event, context) =>
  gateway(event, {
    deadline: { remainingMs: () => context.getRemainingTimeInMillis() },
    clientContext: context.clientContext,
    lambdaRequestId: context.awsRequestId,
    functionVersion: context.functionVersion,
  });
`;

// Writes the entry point into the runtime directory, beside the validators it imports.
export async function emitEntry(
  gatewayId: string,
  runtimeDir: string,
): Promise<void> {
  assertGatewayId(gatewayId);
  await writeGenerated(
    runtimeDir,
    ENTRY_MODULE,
    await formatSource(entryModule(gatewayId), "babel"),
  );
}

// A bundled CommonJS dependency, pino among them, reaches Node's builtins through `require`,
// which an ES module does not have: esbuild leaves a shim that throws unless one is in scope,
// so the module would fail to load rather than fail a request. The bundle makes its own.
const BANNER = [
  HEADER.trimEnd(),
  'import { createRequire as __createRequire } from "node:module";',
  "const require = __createRequire(import.meta.url);",
].join("\n");

// Each module named is bundled as one that exports nothing but an undefined default. The
// gateway's configuration imports every schedule's script, which only the schedule's own function
// runs, so the gateway's bundle leaves each out. A module that imports anything else from one
// fails the bundle, since esbuild refuses an import the module doesn't export. Compared by real
// path, as esbuild resolves a module.
function leavingOut(modules: readonly string[]): esbuild.Plugin {
  return {
    name: "leave-out",
    async setup(build) {
      const left = new Set(
        await Promise.all(modules.map((module) => realpath(module))),
      );
      build.onLoad({ filter: /\.ts$/ }, (args) =>
        left.has(args.path)
          ? { contents: "export default undefined;", loader: "js" }
          : undefined,
      );
    },
  };
}

// Fails the bundle if anything in it imports the module that derives the driver's schemas, which a
// driver gives as a URL so that its parser is never deployed. One named `index` stands for its
// directory, so a helper beside it is refused as well.
function refusingDerive(location: string): esbuild.Plugin {
  return {
    name: "refuse-derive",
    async setup(build) {
      const given = fileURLToPath(location);
      // One that isn't there can't be imported either.
      const module = await realpath(given).catch(() => given);
      const directory = path.dirname(module) + path.sep;
      const isIndex = path.parse(module).name === "index";
      build.onLoad({ filter: /./ }, (args) =>
        args.path === module || (isIndex && args.path.startsWith(directory))
          ? {
              errors: [
                {
                  text: `${args.path} derives the driver's schemas, so nothing deployed may import it`,
                },
              ],
            }
          : undefined,
      );
    },
  };
}

// The deployed artifact: the entry point, the configuration, the validators, the driver and the
// runtime in one module. Bundling here rather than at deployment means a gateway that cannot be
// bundled fails generation, where the cause is at hand. A schedule's entry point is bundled the
// same way, beside it.
export async function bundleEntry(
  runtime: string,
  options: {
    readonly leaveOut?: readonly string[];
    /** The driver's `deriveSchemasModule`. */
    readonly derive?: string;
  } = {},
): Promise<void> {
  // Resolved here because this is a public entry point of its own, and esbuild takes an absolute
  // working directory.
  const runtimeDir = path.resolve(runtime);
  await esbuild.build({
    // esbuild names each module it bundles relative to this, and a run builds in a directory of
    // its own: without it the artifact would carry the name of the directory it was built in,
    // and two runs of the same gateway would differ.
    absWorkingDir: runtimeDir,
    entryPoints: [path.join(runtimeDir, ENTRY_MODULE)],
    outfile: path.join(runtimeDir, BUNDLE_MODULE),
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node26",
    // esbuild's own report would print beside the error it throws, which carries the same
    // messages and reaches the CLI.
    logLevel: "silent",
    banner: { js: BANNER },
    plugins: [
      ...(options.derive === undefined ? [] : [refusingDerive(options.derive)]),
      leavingOut(options.leaveOut ?? []),
    ],
  });
}
