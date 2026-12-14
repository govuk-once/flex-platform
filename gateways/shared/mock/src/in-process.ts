import type { EnvelopeResponse, Validator } from "@repo/gateway-core";
import type { GatewayLogger } from "@repo/gateway-runtime";
import { readUnverifiedCaller } from "@repo/gateway-runtime/caller-token-checks";
import {
  createHandler,
  type GatewayHandler,
  type HandlerConfig,
  type OperationValidators,
} from "@repo/gateway-runtime/handler";
import { verifyingMockChoice } from "@repo/gateway-runtime/mock-choice";

import { createMockExecutor } from "./executor.ts";
import type { GatewayFixtures } from "./fixtures.ts";

// A gateway's mock, answering in the process that calls it, for a domain's unit tests. It is the
// deployed mock's handler, built from the same files, with two parts swapped:
//
// - the caller token is held to every check the gateway makes but those that need its key: the
//   signature, the key it names, when that key signs, and the audience. It must still choose
//   this gateway's mock;
// - the handler logs only what ends in INTERNAL, to stderr, so a bug in the mock shows beside the
//   code it answers, and a passing test prints nothing. Every other refused call is a warning, and
//   a test makes plenty of those on purpose.
//
// The runtime's index is never imported, so the AWS SDK and pino stay out of a client package.

export interface InProcessGatewayOptions {
  readonly config: HandlerConfig;
  readonly fixtures: GatewayFixtures;
  readonly validators: Readonly<Record<string, OperationValidators>>;
  readonly meta?: Readonly<Record<string, Validator>>;
  readonly now?: () => number;
}

/**
 * What a client's in-process mock gives each call: the caller's deadline, and the IDs sent beside
 * the envelope. There is no Lambda to give the rest.
 */
export type InProcessInvocation = Pick<
  Parameters<GatewayHandler>[1],
  "deadline" | "clientContext"
>;

export function createInProcessGateway(
  options: InProcessGatewayOptions,
): (
  event: unknown,
  invocation: InProcessInvocation,
) => Promise<EnvelopeResponse> {
  const now = options.now ?? Date.now;
  const handler = createHandler(options.config, {
    validators: options.validators,
    ...(options.meta === undefined ? {} : { meta: options.meta }),
    execute: createMockExecutor(options.fixtures),
    verifyCallerToken: verifyingMockChoice(
      (token) => Promise.resolve(readUnverifiedCaller(token, now)),
      options.config.id,
      "mock",
    ),
    logger: errorsToStderr({ name: options.config.id }),
  });
  // A version as Lambda reports one it runs unpublished, and an ID of the invocation's own.
  return (event, invocation) =>
    handler(event, {
      ...invocation,
      lambdaRequestId: crypto.randomUUID(),
      functionVersion: "$LATEST",
    });
}

// The handler logs an error it didn't expect as an error, and its own INTERNAL as a warning.
function errorsToStderr(bindings: object): GatewayLogger {
  let bound = bindings;
  const write = (level: string, fields: object, message: string) => {
    process.stderr.write(
      `${JSON.stringify({ level, ...bound, ...fields, msg: message })}\n`,
    );
  };
  return {
    info: () => undefined,
    warn: (fields, message) => {
      const { telemetry } = fields as {
        telemetry?: { details?: { code?: unknown } };
      };
      if (telemetry?.details?.code === "INTERNAL") {
        write("warn", fields, message);
      }
    },
    error: (fields, message) => {
      write("error", fields, message);
    },
    // As pino's: a child takes what is bound as it is made, and nothing bound after.
    child: (more) => errorsToStderr({ ...bound, ...more }),
    setBindings: (more) => {
      bound = { ...bound, ...more };
    },
  };
}
