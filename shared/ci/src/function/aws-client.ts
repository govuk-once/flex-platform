/**
 * What every client of the function's is made with. Two tries, each bounded, so a service that
 * doesn't answer fails the request inside the function's own timeout, and the function answers and
 * logs it. A release that can't be queued waits for two services, the queue and then the table.
 * Without `throwOnRequestTimeout` the SDK only logs a breach of `requestTimeout`.
 *
 * A write is sent again when its answer is lost, so each must be safe to repeat. Making a test user
 * is: Cognito refuses a name it holds, so the request fails and leaves a user nobody signs in as.
 */
export function awsClient(region: string) {
  return {
    region,
    maxAttempts: 2,
    requestHandler: {
      connectionTimeout: 1_000,
      requestTimeout: 1_500,
      throwOnRequestTimeout: true,
    },
  } as const;
}
