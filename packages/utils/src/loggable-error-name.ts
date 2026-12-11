const ERROR_NAME = /^[A-Za-z][A-Za-z0-9]{0,63}$/;

/**
 * Why a call to AWS failed, as a log may say it: the error's name, which for an answer from AWS is
 * its code for it, or `unnamed_error`. Never the message, which can hold what the service sent.
 */
export function loggableErrorName(error: unknown): string {
  return error instanceof Error && ERROR_NAME.test(error.name)
    ? error.name
    : "unnamed_error";
}
