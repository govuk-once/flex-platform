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
