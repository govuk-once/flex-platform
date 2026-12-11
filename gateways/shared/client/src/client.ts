// Calls a gateway's Lambda function directly, typed by the gateway's generated call contract.
// The caller gets back what the gateway answered, an error envelope included. Anything that
// stops it answering is a GatewayInvocationError instead.

import type { LambdaClientConfig } from "@aws-sdk/client-lambda";
import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import type { EnvelopeResponse } from "@repo/gateway-core";
import {
  assertGatewayId,
  GATEWAY_FUNCTION_ALIAS,
  gatewayFunctionName,
  gatewayMockFunctionName,
} from "@repo/gateway-core";
import { isTraceId } from "@repo/utils/is-trace-id";
import { startTimer } from "@repo/utils/start-timer";

import type {
  CallerContext,
  CallResult,
  InvocationFailure,
  SettledCall,
} from "./context.ts";
import { currentCallerContext } from "./context.ts";
import { parseResponse } from "./response.ts";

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

/** The call a `GatewayInvocationError` was thrown for. */
interface InvocationCall {
  readonly gateway: string;
  readonly operation: string;
}

interface InvokeOptions {
  readonly caller: CallerContext;
  readonly callId: string;
  readonly callOptions: CallOptions;
}

/**
 * A call the gateway did not answer. Its message is fixed text, safe to log, and so are the
 * gateway and the operation, which are configuration.
 */
export class GatewayInvocationError extends Error {
  override readonly name = "GatewayInvocationError";

  readonly gateway: string | undefined;
  readonly operation: string | undefined;

  constructor(
    readonly reason: InvocationFailure,
    message: string,
    call?: InvocationCall,
  ) {
    super(message);

    this.gateway = call?.gateway;
    this.operation = call?.operation;
  }
}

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

  // Every operation's function calls this. A domain sees only the functions.
  async function call(
    operation: string,
    input: unknown,
    callOptions: CallOptions = {},
  ): Promise<EnvelopeResponse> {
    const names = functionNames();
    const invocation: InvocationCall = { gateway: gatewayId, operation };
    const caller = currentCallerContext();
    // A test user who chose the gateway's mock is answered by it. The edge signs that choice for a
    // test user alone, and the mock answers no one else.
    const name =
      caller.mockGateways?.includes(gatewayId) === true
        ? names.mock
        : names.gateway;

    // Before the call starts, so an input that can't be serialised throws without settling a call.
    const payload = new TextEncoder().encode(
      JSON.stringify({ operation, input, secure: caller.secure }),
    );

    const callId = crypto.randomUUID();

    const startedAt = Date.now();
    const elapsedMs = startTimer();

    const settleCall = (result: CallResult) => {
      notifyCallSettled(caller, {
        ...invocation,
        callId,
        startedAt,
        durationMs: elapsedMs(),
        result,
      });
    };

    let response: EnvelopeResponse;

    try {
      response = await invokeGateway(name, invocation, payload, {
        caller,
        callId,
        callOptions,
      });
    } catch (error) {
      if (error instanceof GatewayInvocationError) {
        settleCall({ reason: error.reason });
      }

      throw error;
    }

    settleCall(
      response.ok
        ? { outcome: response.outcome }
        : { code: response.error.code },
    );

    return response;
  }

  async function invokeGateway(
    name: string,
    invocation: InvocationCall,
    payload: Uint8Array,
    { caller, callId, callOptions }: InvokeOptions,
  ): Promise<EnvelopeResponse> {
    const remaining = caller.deadline - Date.now();
    if (remaining <= 0) {
      throw new GatewayInvocationError(
        "timed_out",
        "The caller's deadline had passed, so the gateway was not invoked",
        invocation,
      );
    }
    const deadline = AbortSignal.timeout(remaining);
    const command = new InvokeCommand({
      FunctionName: name,
      InvocationType: "RequestResponse",
      // Outside the envelope, so its schemas don't change.
      ClientContext: encodeClientContext(caller, callId),
      Payload: payload,
    });

    let output;
    try {
      output = await lambda.send(command, {
        abortSignal: callOptions.signal
          ? AbortSignal.any([callOptions.signal, deadline])
          : deadline,
      });
    } catch (error) {
      throw invokeError(error, invocation, callOptions.signal, deadline);
    }

    if (output.FunctionError !== undefined) {
      throw new GatewayInvocationError(
        "function_error",
        `The gateway's function failed: ${output.FunctionError}`,
        invocation,
      );
    }
    const response =
      output.StatusCode === 200 && output.Payload
        ? parseResponse(output.Payload)
        : undefined;
    if (response === undefined) {
      throw new GatewayInvocationError(
        "invalid_response",
        "The gateway's answer is not a response envelope",
        invocation,
      );
    }
    // The envelope's shape is checked, not its outcome: the gateway checked that against its
    // schemas before answering.
    return response;
  }

  // Own properties of a plain object, so a stub can replace one. Each function's arguments depend
  // on its operation's input, which TypeScript cannot relate to one function written for all.
  return Object.fromEntries(
    operations.map((operation) => [
      operation,
      // An input left out is sent as the empty object it stands for.
      (input: unknown = {}, callOptions?: CallOptions) =>
        call(operation, input, callOptions),
    ]),
  ) as unknown as GatewayClient<TOperations>;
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

// The SDK's message can carry the service's own text, so only the error's name is kept, which
// for a Lambda refusal is its exception type.
function invokeError(
  error: unknown,
  invocation: InvocationCall,
  signal: AbortSignal | undefined,
  deadline: AbortSignal,
): GatewayInvocationError {
  if (signal?.aborted) {
    return new GatewayInvocationError(
      "aborted",
      "The call was abandoned before the gateway answered",
      invocation,
    );
  }
  if (deadline.aborted) {
    return new GatewayInvocationError(
      "timed_out",
      "The caller's deadline passed before the gateway answered",
      invocation,
    );
  }
  const name = error instanceof Error ? error.name : "a non-error value";
  return new GatewayInvocationError(
    "invoke_failed",
    `The gateway could not be invoked: ${name}`,
    invocation,
  );
}

function encodeClientContext(
  { traceId }: CallerContext,
  callId: string,
): string {
  const custom =
    traceId !== undefined && isTraceId(traceId)
      ? { traceId, callId }
      : { callId };

  return Buffer.from(JSON.stringify({ custom })).toString("base64");
}

function notifyCallSettled(
  { onCallSettled }: CallerContext,
  call: SettledCall,
): void {
  try {
    const returned: unknown = onCallSettled?.(call);

    // An async callback that rejects would otherwise be an unhandled rejection, ending the process.
    if (returned instanceof Promise) void returned.catch(() => undefined);
  } catch {
    // The call's result is unchanged.
  }
}
