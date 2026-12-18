// Calls a gateway's Lambda function directly, typed by the gateway's generated call contract.
// The caller gets back what the gateway answered, an error envelope included. Anything that
// stops it answering is a GatewayInvocationError instead.

import type { LambdaClientConfig } from "@aws-sdk/client-lambda";
import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import {
  assertGatewayId,
  GATEWAY_FUNCTION_ALIAS,
  gatewayFunctionName,
  gatewayMockFunctionName,
} from "@repo/gateway-core";

import type { CallIds } from "./invocation.ts";
import {
  gatewayCall,
  GatewayInvocationError,
  operationFunctions,
} from "./invocation.ts";

/** What a generated contract's `Operations` holds for each operation. */
export interface ContractOperation {
  readonly input: unknown;
  readonly response: unknown;
}

export type ContractOperations<TOperations> = {
  readonly [TName in keyof TOperations]: ContractOperation;
};

export type OperationName<TOperations> = keyof TOperations & string;

export interface CallOptions {
  /** Stops waiting for the gateway. The call may still complete, and is not sent again. */
  readonly signal?: AbortSignal;
}

/**
 * What an operation's function takes: its input, which may be left out where an empty object
 * would do, and the call's options.
 */
export type OperationArguments<TInput> =
  // eslint-disable-next-line @typescript-eslint/no-empty-object-type -- "an empty object would do"
  {} extends TInput
    ? [input?: TInput, options?: CallOptions]
    : [input: TInput, options?: CallOptions];

/**
 * A function per operation, named for it, taking its input. Mapped over the contract's own keys,
 * so each function carries the description the contract gives its operation.
 */
export type GatewayClient<TOperations extends ContractOperations<TOperations>> =
  {
    readonly [TName in keyof TOperations]: (
      ...args: OperationArguments<TOperations[TName]["input"]>
    ) => Promise<TOperations[TName]["response"]>;
  };

/**
 * Every answer a test may choose from a gateway's mock, by operation: an error code, or the name of
 * an answer in the operation's fixture.
 */
export type MockAnswerLists<TOperations> = {
  readonly [TName in keyof TOperations]: readonly string[];
};

/**
 * A gateway's mock: a function that creates a client answering in process, from the gateway's
 * fixtures, carrying the gateway's id and, as `answers`, every answer a test may choose.
 */
export type GatewayMockFactory<
  TOperations extends ContractOperations<TOperations>,
  TGatewayId extends string = string,
  TAnswers extends MockAnswerLists<TOperations> = MockAnswerLists<TOperations>,
> = (() => GatewayClient<TOperations>) & {
  readonly gatewayId: TGatewayId;
  readonly answers: TAnswers;
};

/**
 * What a gateway's client package exports: a function that creates the gateway's client, carrying
 * the gateway's id, so whatever is handed one knows which gateway it calls without being told. It
 * also carries `mock`, which loads the gateway's mock for a domain's tests. Nothing else calls it,
 * and a domain's function never loads the mock.
 */
export type GatewayClientFactory<
  TOperations extends ContractOperations<TOperations>,
  TGatewayId extends string = string,
  TAnswers extends MockAnswerLists<TOperations> = MockAnswerLists<TOperations>,
> = (() => GatewayClient<TOperations>) & {
  readonly gatewayId: TGatewayId;
  readonly mock: () => Promise<
    GatewayMockFactory<TOperations, TGatewayId, TAnswers>
  >;
};

/** The Lambda client's settings, which only this package's tests give. Retries are always off. */
export type LambdaSettings = Omit<
  LambdaClientConfig,
  "maxAttempts" | "retryMode" | "retryStrategy"
>;

// The gateway's function is named from the environment and its id, and invoked through its one
// alias, in the caller's own account and region. The Lambda client takes everything else from
// the environment it runs in, as a domain's function provides it.
export function connect<TOperations extends ContractOperations<TOperations>>(
  /** Asked for on the first call, and no sooner: see `functionNames`. */
  environment: () => string,
  gatewayId: string,
  /** The contract's operations, which codegen lists, since types are gone at runtime. */
  operations: readonly OperationName<TOperations>[],
  settings: LambdaSettings = {},
): GatewayClient<TOperations> {
  // The id is the client's own, so a wrong one is refused as the client is created.
  assertGatewayId(gatewayId);
  // The names need the environment, which is asked for on the first call and kept. A module
  // creates its client as it is imported, and whatever imports it, such as a build, may have no
  // environment to name.
  let named: FunctionNames | undefined;
  const functionNames = (): FunctionNames =>
    (named ??= namesIn(environment(), gatewayId));
  // One attempt only. A retried invoke can repeat an upstream write, and whether a retry is safe
  // depends on the operation and the deadline, which the SDK knows nothing of.
  const lambda = new LambdaClient({ ...settings, maxAttempts: 1 });

  // A test user who chose the gateway's mock is answered by it. The edge signs that choice for a
  // test user alone, and the mock answers no one else.
  const call = gatewayCall(gatewayId, (invocation) => {
    const names = functionNames();
    return async (caller, payload, signal, ids) => {
      const name =
        caller.mockGateways?.includes(gatewayId) === true
          ? names.mock
          : names.gateway;
      const output = await lambda.send(
        new InvokeCommand({
          FunctionName: name,
          InvocationType: "RequestResponse",
          // Outside the envelope, so its schemas don't change.
          ClientContext: encodeClientContext(ids),
          Payload: payload,
        }),
        { abortSignal: signal },
      );
      if (output.FunctionError !== undefined) {
        throw new GatewayInvocationError(
          "function_error",
          `The gateway's function failed: ${output.FunctionError}`,
          invocation,
        );
      }
      return output.StatusCode === 200 ? output.Payload : undefined;
    };
  });

  return operationFunctions<TOperations>(operations, call);
}

interface FunctionNames {
  readonly gateway: string;
  readonly mock: string;
}

// The gateway's function and its mock's, each through its one alias.
function namesIn(environment: string, gatewayId: string): FunctionNames {
  return {
    gateway: `${gatewayFunctionName(environment, gatewayId)}:${GATEWAY_FUNCTION_ALIAS}`,
    mock: `${gatewayMockFunctionName(environment, gatewayId)}:${GATEWAY_FUNCTION_ALIAS}`,
  };
}

function encodeClientContext(custom: CallIds): string {
  return Buffer.from(JSON.stringify({ custom })).toString("base64");
}
