import { traceIdFor } from "@repo/cloudfront-js-utils/trace-id-for";

export interface InvocationContext {
  readonly awsRequestId: string;
  /** `$LATEST` for a function invoked by no version or alias. */
  readonly functionVersion: string;
}

export function invocationFields({
  awsRequestId,
  functionVersion,
}: InvocationContext): {
  readonly lambdaRequestId: string;
  readonly functionVersion: string;
} {
  return { lambdaRequestId: awsRequestId, functionVersion };
}

/**
 * A trace ID for work no request started, such as a scheduled run, made from Lambda's ID for the
 * invocation and when it started, in epoch milliseconds.
 */
export function invocationTraceId(
  { awsRequestId }: InvocationContext,
  nowMs: number,
): string {
  return traceIdFor(awsRequestId, nowMs / 1000);
}
