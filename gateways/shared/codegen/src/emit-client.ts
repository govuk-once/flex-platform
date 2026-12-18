import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";

import { assertGatewayId } from "@repo/gateway-core";
import type { GatewayFixtures } from "@repo/gateway-mock";
import {
  declarations,
  externalTo,
  manifestPlugin,
  PACKAGE_OUTPUT,
} from "@repo/rolldown-config";
import { sortedEntries } from "@repo/utils/sorted-entries";
import { sortedNames } from "@repo/utils/sorted-names";
import { rolldown } from "rolldown";

import {
  CLIENT_ENTRY_MODULE,
  CLIENT_MOCK_MODULE,
  CONTRACT_MODULE,
  FIXTURES_MODULE,
  MOCK_CONFIG_MODULE,
  MOCK_DIR,
  PACKAGE_DIR,
  RUNTIME_DIR,
  VALIDATORS_DIR,
  VALIDATORS_MODULE,
} from "./layout.ts";
import {
  assertIdentifier,
  formatSource,
  HEADER,
  writeGenerated,
} from "./output.ts";

// A gateway's client, as a package a domain installs: the gateway's call contract, and a
// function that creates a client typed by it. The client itself is the published gateway client,
// which the package names as its one peer, so a domain calling several gateways has one copy of
// it, one GatewayInvocationError and one caller context. The shared types the contract names are
// bundled in, since they are not published.
//
// The package's mock is a second client, for a domain's tests, answered in process by the gateway's
// mock: the deployed mock's handler, from the same fixtures, configuration and validators, with no
// AWS SDK and no pino. Its code is bundled into an entry of its own, which the package doesn't
// export. The client's factory loads it, as `mock`, through an import no bundler follows, so
// nothing of it reaches a domain's function.

const CLIENT_PACKAGE = "@govuk-once/flex-gateway-client";
const SHARED_TYPES = "@repo/gateway-core";
const IN_PROCESS_MOCK = "@repo/gateway-mock/in-process";
// The answers' types, which the package's declarations hold.
const MOCK_ANSWERS = "@repo/gateway-mock/answers";

// The mock's entry, which the package holds beside its index without exporting it.
const MOCK_ENTRY = "mock";

// Resolved as this package resolves them, so a gateway needs neither as a dependency of its own.
const require = createRequire(import.meta.url);

/** The package is named from the gateway's id, so it refuses the ids its function name does. */
export function clientPackageName(gatewayId: string): string {
  assertGatewayId(gatewayId);
  return `@govuk-once/flex-gateway-${gatewayId}-client`;
}

/**
 * The function the package exports, named for the gateway so that a domain importing several
 * gateways' packages has no two exports of the same name.
 */
export function clientFactoryName(gatewayId: string): string {
  assertGatewayId(gatewayId);
  const name = `create${gatewayId
    .split("-")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("")}Client`;
  assertIdentifier(name, "Client factory");
  return name;
}

/** The function the package's mock exports, named apart from the client's for the same reason. */
export function mockClientFactoryName(gatewayId: string): string {
  return clientFactoryName(gatewayId).replace(/^create/, "createMock");
}

const createCall = (
  create: string,
  id: string,
  operations: readonly string[],
  extra = "",
) =>
  `${create}<Operations>(${JSON.stringify(id)}, ${JSON.stringify(operations)}${extra})`;

// The names of the answers each operation's fixture holds, as a type: an operation with none is left
// out. Each name is written as a string literal, as every value that reaches generated code is.
const namedAnswersType = (fixtures: GatewayFixtures) =>
  `{ ${sortedEntries(fixtures)
    .map(
      ([operation, { answers = {} }]) =>
        [operation, sortedNames(Object.keys(answers))] as const,
    )
    .filter(([, names]) => names.length > 0)
    .map(
      ([operation, names]) =>
        `readonly ${JSON.stringify(operation)}: ${names.map((name) => JSON.stringify(name)).join(" | ")};`,
    )
    .join(" ")} }`;

// What a test may choose from the mock, as both entries type it.
const ANSWERS_TYPE = "ChoosableAnswers<Operations, NamedAnswers>";

const mockFactoryType = (id: string) =>
  `GatewayMockFactory<Operations, ${JSON.stringify(id)}, ${ANSWERS_TYPE}>`;

const entryModule = (
  id: string,
  operations: readonly string[],
  fixtures: GatewayFixtures,
) => `
// The client for gateway ${JSON.stringify(id)}: its call contract, and a client typed by it.
import {
  createGatewayClient,
  type GatewayClientFactory,
  type GatewayMockFactory,
} from "${CLIENT_PACKAGE}";
import type { ChoosableAnswers } from "${MOCK_ANSWERS}";

import type { Operations } from "./${CONTRACT_MODULE}";

export type * from "./${CONTRACT_MODULE}";

/** The answers the gateway's fixtures name, by operation, which a test may choose from its mock. */
export type NamedAnswers = ${namedAnswersType(fixtures)};

// The mock's module, beside this one in the package. Held apart from the import, so no bundler
// follows it: a domain's function never holds the mock, and only a test loads it.
const MOCK_MODULE = "./${MOCK_ENTRY}.js";

/**
 * A client for the gateway ${JSON.stringify(id)}, with a function for each of its operations. It invokes the
 * gateway's function, named from its id and the environment \`FLEX_ENVIRONMENT\` names, in the
 * caller's own account and region. It carries the gateway's id as \`gatewayId\`, and as \`mock\` a
 * function that loads the gateway's mock, for a domain's tests.
 */
export const ${clientFactoryName(id)}: GatewayClientFactory<Operations, ${JSON.stringify(id)}, ${ANSWERS_TYPE}> = Object.assign(
  () => ${createCall("createGatewayClient", id, operations)},
  {
    gatewayId: ${JSON.stringify(id)},
    mock: () =>
      import(MOCK_MODULE).then(
        (module: { readonly ${mockClientFactoryName(id)}: ${mockFactoryType(id)} }) =>
          module.${mockClientFactoryName(id)},
      ),
  } as const,
);
`;

// The mock is the deployed mock's handler, read from the files codegen wrote for it, so the two
// answer from the same fixtures, the same configuration and the same validators.
const mockModule = (id: string, operations: readonly string[]) => `
// The in-process mock of gateway ${JSON.stringify(id)}, for a domain's tests.
import type { GatewayMockFactory } from "${CLIENT_PACKAGE}";
import { createMockGatewayClient } from "${CLIENT_PACKAGE}/mock";
import { type ChoosableAnswers, choosableAnswers } from "${MOCK_ANSWERS}";
import { createInProcessGateway } from "${IN_PROCESS_MOCK}";

import config from "../${MOCK_DIR}/${MOCK_CONFIG_MODULE}";
import fixtures from "../${MOCK_DIR}/${FIXTURES_MODULE}";
import { meta, validators } from "../${RUNTIME_DIR}/${VALIDATORS_DIR}/${VALIDATORS_MODULE}";
// From the package's own entry, by its name, so the contract and the answers' names are declared
// once, in its index.
import type { NamedAnswers, Operations } from "${clientPackageName(id)}";

// Built once, as the deployed mock's handler is, and shared by every client the factory creates.
const gateway = createInProcessGateway({ config, fixtures, validators, meta });

/**
 * A client for the gateway ${JSON.stringify(id)} that answers in this process, from the gateway's fixtures,
 * as its deployed mock does. It invokes nothing and needs no environment. Its calls are made in a
 * caller context, as the client's are, and the caller token must choose this gateway's mock. It
 * carries the gateway's id as \`gatewayId\`, as the client's function does, and as \`answers\` every
 * answer a test may choose for each operation.
 */
export const ${mockClientFactoryName(id)}: ${mockFactoryType(id)} = Object.assign(
  () => ${createCall("createMockGatewayClient", id, operations, ", gateway")},
  {
    gatewayId: ${JSON.stringify(id)},
    answers: choosableAnswers<Operations, NamedAnswers>(fixtures),
  } as const,
);
`;

// Writes the client's entry points beside the contract they re-export.
export async function emitClient(
  gatewayId: string,
  operations: readonly string[],
  fixtures: GatewayFixtures,
  clientDir: string,
): Promise<void> {
  const sorted = sortedNames(operations);
  await writeGenerated(
    clientDir,
    CLIENT_ENTRY_MODULE,
    await formatSource(entryModule(gatewayId, sorted, fixtures), "typescript"),
  );
  await writeGenerated(
    clientDir,
    CLIENT_MOCK_MODULE,
    await formatSource(mockModule(gatewayId, sorted), "typescript"),
  );
}

// The version of the gateway client this package is generated with.
async function sharedClientVersion(): Promise<string> {
  const manifest = JSON.parse(
    await readFile(require.resolve(`${CLIENT_PACKAGE}/package.json`), "utf-8"),
  ) as { readonly version: string };
  return manifest.version;
}

function majorOf(clientVersion: string): number {
  const match = /^(\d+)\.\d+\.\d+$/.exec(clientVersion);
  if (match === null) {
    throw new Error(
      `The gateway client's version ${JSON.stringify(clientVersion)} is not a release version.`,
    );
  }
  return Number(match[1]);
}

/**
 * The package's version: the gateway client's major, then the number of the gateway's latest
 * schema version. So a gateway's package changes minor exactly when its contract does, and
 * follows the client to a new major.
 */
export function clientPackageVersion(
  clientVersion: string,
  schemaVersion: string,
): string {
  if (!/^\d+$/.test(schemaVersion) || Number(schemaVersion) < 1) {
    throw new Error(
      `The schema version ${JSON.stringify(schemaVersion)} is not a version number.`,
    );
  }
  return `${majorOf(clientVersion)}.${Number(schemaVersion)}.0`;
}

/**
 * The gateway client this package is generated with, or any later release of the same major.
 * Spelled out, because under 1.0.0 a caret admits only the same minor.
 */
export function clientPeerRange(clientVersion: string): string {
  return `>=${clientVersion} <${majorOf(clientVersion) + 1}.0.0`;
}

// The package a domain installs, in the client directory's own `package/`: its manifest, the
// bundled module and its bundled declarations, built in one pass from the same entry point so the
// two cannot disagree about what is external.
export async function bundleClient(
  gatewayId: string,
  schemaVersion: string,
  clientDir: string,
): Promise<void> {
  const name = clientPackageName(gatewayId);
  const clientVersion = await sharedClientVersion();
  const version = clientPackageVersion(clientVersion, schemaVersion);
  const peers = { [CLIENT_PACKAGE]: clientPeerRange(clientVersion) };
  const packageDir = path.join(clientDir, PACKAGE_DIR);

  const build = await rolldown({
    // Module names in the output are relative to this, so they do not carry the directory the
    // build ran in.
    cwd: clientDir,
    input: {
      index: path.join(clientDir, CLIENT_ENTRY_MODULE),
      [MOCK_ENTRY]: path.join(clientDir, CLIENT_MOCK_MODULE),
    },
    platform: "node",
    // The package's own name is the mock's way to its index's types, never bundled into it.
    external: externalTo([...Object.keys(peers), name]),
    resolve: {
      alias: {
        [SHARED_TYPES]: require.resolve(SHARED_TYPES),
        [IN_PROCESS_MOCK]: require.resolve(IN_PROCESS_MOCK),
        [MOCK_ANSWERS]: require.resolve(MOCK_ANSWERS),
      },
    },
    plugins: [
      declarations(),
      manifestPlugin({
        name,
        version,
        description: `The client for the Flex gateway "${gatewayId}".`,
        // The mock is the index's to load, so the package exports the index alone.
        exported: ["index"],
        peerDependencies: peers,
      }),
    ],
  });
  try {
    await build.write({
      dir: packageDir,
      ...PACKAGE_OUTPUT,
      banner: HEADER.trimEnd(),
    });
  } finally {
    await build.close();
  }
}
