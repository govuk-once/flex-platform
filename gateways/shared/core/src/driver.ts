import type { SecureClaims } from "./envelope.ts";
import type { ErrorCode } from "./errors.ts";

// What a driver may put in a log line beside its message: scalars only, so nothing nested is
// logged by accident, as with payload fields.
export type DriverLogFields = Readonly<
  Record<string, string | number | boolean | null>
>;

// A log line from a driver, about the call it is making. The runtime adds the operation, which
// has matched a configured one by then, and keeps the fields apart from its own. The message and
// the fields are the driver's to keep safe: never a credential, a payload value, or text a caller
// or an upstream wrote.
export interface DriverLogger {
  info(message: string, fields?: DriverLogFields): void;
  warn(message: string, fields?: DriverLogFields): void;
}

// What an upstream's answer is in the gateway's terms: the outcome it maps to, or the error code.
// Never a status, a header or anything else of the transport's.
export type UpstreamResult =
  { readonly outcome: string } | { readonly code: ErrorCode };

// What a driver tells the runtime about one attempt, for the line the runtime logs for it.
export interface UpstreamAttempt {
  answeredWith(result: UpstreamResult): void;
  replayed(): void;
  // The upstream refused the gateway's credentials, whether or not the request was sent again.
  credentialsRefused(): void;
}

// The contract between the runtime and a driver's executor, as types only. The runtime builds
// the context; a driver's createExecutor returns the execute function.
export interface DriverContext {
  // The claims of the caller token the runtime verified for this call. An operation's secure
  // bindings already hold its input to them, so a driver that sends the input needs none of
  // them. They are the caller's own identifiers: a driver never logs them.
  readonly caller: SecureClaims;
  readonly log: DriverLogger;
  upstream<T>(
    fn: (signal: AbortSignal, attempt: UpstreamAttempt) => Promise<T>,
  ): Promise<T>;
  // Reports something about the exchange beside its result, under the name the gateway declares
  // for it. Through the context rather than the result, because a driver that fails throws, and
  // what it learnt before it threw is what a caller most needs. The runtime keeps what the
  // gateway declared, validates it and leaves out what fails; nothing reported can fail a call.
  meta(name: string, value: unknown): void;
}

export interface OperationResult<TOutcome extends string = string> {
  readonly outcome: TOutcome;
  readonly data: unknown;
}

export type ExecuteFn = (
  ctx: DriverContext,
  operation: string,
  input: unknown,
) => Promise<OperationResult>;

// The supertype of every custom handler. `never` parameters make any handler assignable to it
// whatever input it declares and whatever the driver passes after it; drivers narrow both.
export type OperationHandler = (
  input: never,
  ...context: never[]
) => Promise<OperationResult>;
