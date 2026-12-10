import { AsyncLocalStorage } from "node:async_hooks";

import type { ErrorCode } from "@repo/gateway-core";

// What the client sends on its caller's behalf, for the whole of the caller's own invocation. The
// SDK runs a domain's handler inside withCallerContext, and every call made from it, however many
// awaits deep, carries the context. A call made outside one is a bug in the caller, and is refused
// before anything is sent. Only the client reads the storage: the `caller` entry exports the
// function that sets it and nothing that reads it, so the caller token is not offered to the rest of
// a domain's code.

/**
 * The caller token, as the request's `x-flex-secure` header carried it, passed on unchanged. The
 * gateway verifies it, and compares an operation's bound input with its claims.
 */
export interface SecureContext {
  readonly token: string;
}

export interface CallerContext {
  /**
   * When the caller stops waiting, in epoch milliseconds. A call is abandoned then, and one made
   * after it is not sent. The caller keeps its own margin for answering after a call.
   */
  readonly deadline: number;
  /** Without it a call sends none, and the gateway refuses the call as `UNAUTHENTICATED`. */
  readonly secure?: SecureContext;
  /**
   * The gateways, by id, whose mocks the caller chose, as the caller token says. A call to one of
   * them invokes its mock instead. Only a test user's token can choose one.
   */
  readonly mockGateways?: readonly string[];
  readonly traceId?: string;
  /** If it throws, the call's result is unchanged. */
  readonly onCallSettled?: (call: SettledCall) => void;
}

export type InvocationFailure =
  /** The call ended before Lambda answered: refused, throttled or unreachable. */
  | "invoke_failed"
  /** The function failed rather than answering, as it does when it times out. */
  | "function_error"
  /** The function answered with something that is not a response envelope. */
  | "invalid_response"
  /** The caller's signal stopped the wait. */
  | "aborted"
  /** The caller's deadline passed: the call was abandoned, or not sent. */
  | "timed_out";

export type CallResult =
  | { readonly outcome: string }
  | { readonly code: ErrorCode }
  | { readonly reason: InvocationFailure };

export interface SettledCall {
  readonly gateway: string;
  readonly operation: string;
  readonly callId: string;
  readonly startedAt: number;
  readonly durationMs: number;
  readonly result: CallResult;
}

const storage = new AsyncLocalStorage<CallerContext>();

/** Runs `fn` with `context` as the context of every gateway call made from it. */
export function withCallerContext<T>(context: CallerContext, fn: () => T): T {
  if (!Number.isFinite(context.deadline)) {
    throw new TypeError(
      "A caller's deadline must be a finite number of milliseconds since the epoch.",
    );
  }
  return storage.run(context, fn);
}

export function currentCallerContext(): CallerContext {
  const context = storage.getStore();
  if (context === undefined) {
    throw new Error(
      "A gateway call must be made inside withCallerContext, which the domain SDK sets for a handler.",
    );
  }
  return context;
}
