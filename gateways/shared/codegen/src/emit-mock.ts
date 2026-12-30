import { assertGatewayId } from "@repo/gateway-core";
import type { GatewayFixtures } from "@repo/gateway-mock";
import { sortedEntries } from "@repo/utils/sorted-entries";

import { bundleEntry } from "./emit-entry.ts";
import {
  ENTRY_MODULE,
  FIXTURES_MODULE,
  MOCK_CONFIG_MODULE,
  RUNTIME_DIR,
  VALIDATORS_DIR,
  VALIDATORS_MODULE,
} from "./layout.ts";
import type { AnyGatewayConfig } from "./load-config.ts";
import { formatSource, writeGenerated } from "./output.ts";

// A gateway's mock: the gateway's own runtime, answering from its fixtures instead of its
// upstream. Everything before and after execution is the gateway's, so a caller meets the same
// envelope, the same validation and the same codes from the mock as from the gateway.
//
// The mock never imports the configuration. That would bring the driver and any custom handlers
// with it, and the mock runs neither. Codegen writes out what the runtime reads from it instead,
// regenerated from the configuration on every run, so the two cannot drift apart.

// What the runtime reads from a configuration: the gateway's id, its policy, and each operation's
// secure bindings and log selections. Nothing a driver reads.
function runtimeConfig(config: AnyGatewayConfig): object {
  return {
    id: config.id,
    ...(config.policy === undefined ? {} : { policy: config.policy }),
    operations: Object.fromEntries(
      sortedEntries(config.operations).map(([name, operation]) => [
        name,
        {
          ...(operation.secure === undefined
            ? {}
            : { secure: operation.secure }),
          ...(operation.log === undefined ? {} : { log: operation.log }),
        },
      ]),
    ),
  };
}

const entryModule = (id: string) => `
// Entry point for the mock of gateway ${JSON.stringify(id)}. It reads no secret and calls no upstream: it
// verifies the caller token, as the gateway does, answers only a caller whose token chooses the
// mock, and answers from the gateway's fixtures. The platform calls the handler; nothing else is
// exported.
import { createMockExecutor } from "@repo/gateway-mock";
import {
  createHandler,
  createLogger,
  readCallerTokenVerifier,
  readEnvironment,
  verifyingMockChoice,
} from "@repo/gateway-runtime";

import config from "./${MOCK_CONFIG_MODULE}";
import fixtures from "./${FIXTURES_MODULE}";
import { meta, validators } from "../${RUNTIME_DIR}/${VALIDATORS_DIR}/${VALIDATORS_MODULE}";

// Read as the gateway's own entry point reads them, so the mock's lines hold the same fields.
const { environment } = readEnvironment();
const gateway = createHandler(config, {
  validators,
  meta,
  execute: createMockExecutor(fixtures),
  verifyCallerToken: verifyingMockChoice(
    readCallerTokenVerifier(),
    config.id,
    "mock",
  ),
  logger: createLogger(config.id, environment),
});

export const handler = (event, context) =>
  gateway(event, {
    deadline: { remainingMs: () => context.getRemainingTimeInMillis() },
    clientContext: context.clientContext,
    lambdaRequestId: context.awsRequestId,
    functionVersion: context.functionVersion,
  });
`;

// Written with JSON.stringify, as every name and value that reaches generated code is.
const dataModule = async (value: unknown): Promise<string> =>
  formatSource(`export default ${JSON.stringify(value)};\n`, "babel");

// Writes the mock beside the gateway's runtime, whose validators it imports, and bundles it. The
// fixtures are written in name order, so the same fixtures give the same module.
export async function emitMock(
  config: AnyGatewayConfig,
  fixtures: GatewayFixtures,
  mockDir: string,
): Promise<void> {
  assertGatewayId(config.id);
  await writeGenerated(
    mockDir,
    MOCK_CONFIG_MODULE,
    await dataModule(runtimeConfig(config)),
  );
  await writeGenerated(
    mockDir,
    FIXTURES_MODULE,
    await dataModule(Object.fromEntries(sortedEntries(fixtures))),
  );
  await writeGenerated(
    mockDir,
    ENTRY_MODULE,
    await formatSource(entryModule(config.id), "babel"),
  );
  await bundleEntry(mockDir);
}
