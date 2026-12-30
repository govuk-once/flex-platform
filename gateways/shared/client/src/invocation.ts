// How a client calls its gateway, up to the transport that carries the call, and what it throws
// for a call the gateway didn't answer. Both entries share it, the client and its in-process mock,
// so a domain meets the same caller context, deadline, envelope, IDs, settled calls and errors
// whichever answered. Nothing here reaches AWS.

import type { EnvelopeResponse } from "@repo/gateway-core";
import { isTraceId } from "@repo/utils/is-trace-id";
import { startTimer } from "@repo/utils/start-timer";

import type {
  CallOptions,
  ContractOperations,
  GatewayClient,
  OperationName,
} from "./client.ts";
import type {
  CallerContext,
  CallResult,
  InvocationFailure,
  SettledCall,
} from "./context.ts";
import { currentCallerContext } from "./context.ts";
import { parseResponse } from "./response.ts";

/** The call a `GatewayInvocationError` was thrown for. */
export interface InvocationCall {
  readonly gateway: string;
  readonly operation: string;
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

/**
 * The IDs sent beside a call's envelope, outside it, so its schemas don't change: the call's own,
 * and the caller's trace ID when it has its form.
 */
export interface CallIds {
  readonly traceId?: string;
  readonly callId: string;
}

/**
 * Sends one call's payload, the envelope the gateway is sent, with its IDs, for its caller, and
 * gives back what it answered, or undefined for an answer that can't be an envelope. It stops at
 * `signal`. Whatever it throws, other than a `GatewayInvocationError`, is a call that went
 * unanswered, and only its name is kept.
 */
export type Send = (
  caller: CallerContext,
  payload: Uint8Array,
  signal: AbortSignal,
  ids: CallIds,
) => Promise<Uint8Array | undefined>;

/**
 * What carries a call, made ready before anything else is done for it. A setup error thrown here,
 * such as an environment that names no gateway, is thrown as it is, even outside a caller context.
 */
export type Transport = (call: InvocationCall) => Send;

// The longest `AbortSignal.timeout` can wait. Past it, the signal aborts at once, or it throws.
const MAX_WAIT_MS = 2 ** 31 - 1;

interface SendOptions {
  readonly caller: CallerContext;
  readonly ids: CallIds;
  readonly callOptions: CallOptions;
}

/** One function for every operation's calls, carried by `transport`. */
export function gatewayCall(
  gatewayId: string,
  transport: Transport,
): (
  operation: string,
  input: unknown,
  callOptions?: CallOptions,
) => Promise<EnvelopeResponse> {
  return async (operation, input, callOptions = {}) => {
    const invocation: InvocationCall = { gateway: gatewayId, operation };
    const send = transport(invocation);
    const caller = currentCallerContext();

    // Before the call starts, so an input that can't be serialised throws without settling a call.
    const payload = new TextEncoder().encode(
      JSON.stringify({ operation, input, secure: caller.secure }),
    );

    const callId = crypto.randomUUID();
    const { traceId } = caller;
    const ids: CallIds =
      traceId !== undefined && isTraceId(traceId)
        ? { traceId, callId }
        : { callId };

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
      response = await sendCall(send, invocation, payload, {
        caller,
        ids,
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
  };
}

async function sendCall(
  send: Send,
  invocation: InvocationCall,
  payload: Uint8Array,
  { caller, ids, callOptions }: SendOptions,
): Promise<EnvelopeResponse> {
  // Whole milliseconds, the only kind `AbortSignal.timeout` takes.
  const remaining = Math.trunc(caller.deadline - Date.now());
  if (remaining <= 0) {
    throw new GatewayInvocationError(
      "timed_out",
      "The caller's deadline had passed, so the gateway was not invoked",
      invocation,
    );
  }
  const deadline = AbortSignal.timeout(Math.min(remaining, MAX_WAIT_MS));

  let answered;
  try {
    answered = await send(
      caller,
      payload,
      callOptions.signal
        ? AbortSignal.any([callOptions.signal, deadline])
        : deadline,
      ids,
    );
  } catch (error) {
    throw unanswered(error, invocation, callOptions.signal, deadline);
  }

  const response = answered === undefined ? undefined : parseResponse(answered);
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

// A transport's error can carry the service's own text, so only the error's name is kept, which
// for a Lambda refusal is its exception type.
function unanswered(
  error: unknown,
  invocation: InvocationCall,
  signal: AbortSignal | undefined,
  deadline: AbortSignal,
): GatewayInvocationError {
  // The transport's own answer, such as a function error, stands, whatever fired as it arrived.
  if (error instanceof GatewayInvocationError) return error;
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

// Own properties of a plain object, so a stub can replace one. Each function's arguments depend
// on its operation's input, which TypeScript cannot relate to one function written for all.
export function operationFunctions<
  TOperations extends ContractOperations<TOperations>,
>(
  operations: readonly OperationName<TOperations>[],
  call: (
    operation: string,
    input: unknown,
    callOptions?: CallOptions,
  ) => Promise<unknown>,
): GatewayClient<TOperations> {
  return Object.fromEntries(
    operations.map((operation) => [
      operation,
      // An input left out is sent as the empty object it stands for.
      (input: unknown = {}, callOptions?: CallOptions) =>
        call(operation, input, callOptions),
    ]),
  ) as unknown as GatewayClient<TOperations>;
}
