// What the app answers a request within, from the invocation: how long it has, and the IDs that tie
// its lines to Lambda's and to its X-Ray trace.
//
// A request has until whichever ends first: the invocation, or the API's wait for it. They differ
// on a cold start, since the API starts waiting when it receives the request, before the function
// is ready, and the invocation's time starts after. So without the API's own, the SDK could answer
// after the API had already answered a 504 for it.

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

// The X-Ray trace the invocation is in, or undefined where Lambda names none that can be read.
function readXrayTraceId(): string | undefined {
  const root = process.env[XRAY_TRACE_ID_ENV]?.split(";")
    .find((part) => part.startsWith("Root="))
    ?.slice("Root=".length);

  return root !== undefined && isTraceId(root) ? root : undefined;
}

// An event with no time of receipt, as a null one has none, leaves only the invocation's own time to
// go by. This never throws for an event, so one that cannot be read is still answered by the app.
function remainingTimeMs(
  event: ProxyEvent | null,
  context: LambdaContext,
): number {
  const invocation = context.getRemainingTimeInMillis();

  const receivedAt = event?.requestContext?.requestTimeEpoch;

  return receivedAt === undefined
    ? invocation
    : Math.min(invocation, receivedAt + API_TIMEOUT_MS - Date.now());
}

export function appContextFrom(
  event: ProxyEvent | null,
  context: LambdaContext,
): AppContext {
  return {
    remainingTimeMs: remainingTimeMs(event, context),
    lambdaRequestId: context.awsRequestId,
    xrayTraceId: readXrayTraceId(),
  };
}
