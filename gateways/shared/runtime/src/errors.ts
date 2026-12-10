import type { ErrorCode } from "@repo/gateway-core";
import { isErrorCode } from "@repo/gateway-core";

// A deliberate diagnostic. Its message is written to be logged; the runtime records it as is.
export class GatewayError extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = "GatewayError";
    this.code = code;
  }
}

// A GatewayError whose code is one of the gateway's. One that names anything else, which only
// untyped code can raise, has its own code wrong, so its message is trusted no more than any
// other error's.
export function isDeclaredError(err: unknown): err is GatewayError {
  return err instanceof GatewayError && isErrorCode(err.code);
}
