// What the app answers a request within, from the invocation: how long it has, whether it waited
// for the function to start, and the IDs that tie its lines to API Gateway's, Lambda's and its X-Ray
// trace.
//
// A request has until whichever ends first: the invocation, or the API's wait for it. They differ
// on a cold start, since the API starts waiting when it receives the request, before the function
// is ready, and the invocation's time starts after. So without the API's own, the SDK could answer
// after the API had already answered a 504 for it.
//
// A cold start is measured the same way: the process's first request, received before the function
// had loaded. Lambda can start a process before any request needs it, for provisioned concurrency
// or on its own, and that process's first request waited for nothing. A request with no time of
// receipt, which no API sent, is cold when it is the process's first.

import { isApiRequestId } from "@repo/utils/is-api-request-id";
import { isTraceId } from "@repo/utils/is-trace-id";

import type { AppContext } from "../runtime/app.ts";
import type { ProxyEvent } from "./event.ts";

// What API Gateway waits where an API sets no timeout of its own, as a domain's does not.
const API_TIMEOUT_MS = 29_000;

// Set by Lambda for each invocation, as `Root=<trace ID>;Parent=<segment>;Sampled=<0 or 1>`.
const XRAY_TRACE_ID_ENV = "_X_AMZN_TRACE_ID";

export interface LambdaContext {
  readonly awsRequestId: string;
  getRemainingTimeInMillis(): number;
}

/** The function's load, as an invocation arrives. */
export interface FunctionLoad {
  /** When the function had loaded, in epoch milliseconds. */
  readonly loadedAt: number;
  /** Whether this is the first invocation the process answers. */
  readonly firstInvocation: boolean;
}

// The X-Ray trace the invocation is in, or undefined where Lambda names none that can be read.
function readXrayTraceId(): string | undefined {
  const root = process.env[XRAY_TRACE_ID_ENV]?.split(";")
    .find((part) => part.startsWith("Root="))
    ?.slice("Root=".length);

  return root !== undefined && isTraceId(root) ? root : undefined;
}

// An event with no time of receipt, as a null one has none, leaves only the invocation's own time to
// go by.
function remainingTimeMs(
  receivedAt: number | undefined,
  context: LambdaContext,
): number {
  const invocation = context.getRemainingTimeInMillis();

  return receivedAt === undefined
    ? invocation
    : Math.min(invocation, receivedAt + API_TIMEOUT_MS - Date.now());
}

// This never throws for an event, so one that cannot be read is still answered by the app.
export function appContextFrom(
  event: ProxyEvent | null,
  context: LambdaContext,
  { loadedAt, firstInvocation }: FunctionLoad,
): AppContext {
  const { requestId, requestTimeEpoch } = event?.requestContext ?? {};

  return {
    remainingTimeMs: remainingTimeMs(requestTimeEpoch, context),
    coldStart:
      firstInvocation &&
      (requestTimeEpoch === undefined || requestTimeEpoch < loadedAt),
    apiRequestId: isApiRequestId(requestId) ? requestId : undefined,
    lambdaRequestId: context.awsRequestId,
    xrayTraceId: readXrayTraceId(),
  };
}
