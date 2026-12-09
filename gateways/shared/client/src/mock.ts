// The entry a gateway's client package builds its in-process mock on, for a domain's unit tests.
// The mock is a client like any other: the same functions, called from the same caller context,
// sending the same envelope and failing with the same GatewayInvocationError. Only the transport
// differs. In place of the gateway's function, the call goes to the gateway's handler, which the
// package gives it, in the same process, through JSON both ways as a call to the gateway goes.

import { assertGatewayId } from "@repo/gateway-core";

import type {
  ContractOperations,
  GatewayClient,
  OperationName,
} from "./client.ts";
import { gatewayCall, operationFunctions } from "./invocation.ts";

/**
 * A gateway's handler, answering in this process: the envelope the gateway is sent, how long the
 * caller has left, and the IDs sent beside the envelope, as Lambda would give them.
 */
export type InProcessGateway = (
  event: unknown,
  invocation: {
    readonly deadline: { readonly remainingMs: () => number };
    readonly clientContext: {
      readonly custom: { readonly traceId?: string; readonly callId: string };
    };
  },
) => Promise<unknown>;

/**
 * A client for the gateway with this id, with a function for each of `operations`, whose calls
 * `gateway` answers in this process. It needs no environment and invokes nothing. A gateway's own
 * client package calls this for its mock.
 */
export function createMockGatewayClient<
  TOperations extends ContractOperations<TOperations>,
>(
  gatewayId: string,
  operations: readonly OperationName<TOperations>[],
  gateway: InProcessGateway,
): GatewayClient<TOperations> {
  assertGatewayId(gatewayId);

  const call = gatewayCall(
    gatewayId,
    () => async (caller, payload, signal, ids) => {
      signal.throwIfAborted();
      const answer = gateway(JSON.parse(new TextDecoder().decode(payload)), {
        deadline: { remainingMs: () => caller.deadline - Date.now() },
        clientContext: { custom: ids },
      });
      return new TextEncoder().encode(
        JSON.stringify(await untilAborted(answer, signal)),
      );
    },
  );

  return operationFunctions<TOperations>(operations, call);
}

// The handler can't be stopped, so the caller stops waiting for it, as it stops waiting for Lambda.
function untilAborted<T>(answer: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stop = () => {
      reject(new Error("The caller stopped waiting"));
    };
    signal.addEventListener("abort", stop, { once: true });
    answer.then(resolve, reject).finally(() => {
      signal.removeEventListener("abort", stop);
    });
  });
}
