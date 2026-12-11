import { isRecord } from "@repo/utils/is-record";
import { isTraceId } from "@repo/utils/is-trace-id";
import { ownValue } from "@repo/utils/own-value";

import type { DeadlineProvider } from "./context.ts";

/** What the generated entry point passes for each invocation, from Lambda's context. */
export interface Invocation {
  readonly deadline: DeadlineProvider;
  /** Lambda's `ClientContext`, as its runtime decoded it: what the caller sent beside the event. */
  readonly clientContext?: unknown;
  readonly lambdaRequestId: string;
  readonly functionVersion: string;
}

/** The IDs a calling domain sends, each kept only when it has its form. */
interface CallIds {
  readonly traceId?: string;
  readonly callId?: string;
}

const CALL_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function readCallIds(clientContext: unknown): CallIds {
  const custom = isRecord(clientContext)
    ? ownValue(clientContext, "custom")
    : undefined;

  if (!isRecord(custom)) return {};

  const traceId = ownValue(custom, "traceId");
  const callId = ownValue(custom, "callId");

  return {
    ...(typeof traceId === "string" && isTraceId(traceId) && { traceId }),
    ...(typeof callId === "string" && CALL_ID.test(callId) && { callId }),
  };
}
