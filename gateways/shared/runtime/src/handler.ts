import type {
  DriverDefinition,
  GatewayConfig,
  OperationConfig,
} from "@repo/gateway-config";
import type {
  EnvelopeMeta,
  EnvelopeResponse,
  ExecuteFn,
  MetaValue,
  OperationResult,
  SignalRuling,
  Validator,
} from "@repo/gateway-core";
import { ERROR_CODES } from "@repo/gateway-core";
import { describeUnexpectedError } from "@repo/utils/describe-unexpected-error";
import { holdsKey } from "@repo/utils/holds-key";
import { isScalar } from "@repo/utils/is-scalar";
import { ownValue } from "@repo/utils/own-value";
import { startTimer } from "@repo/utils/start-timer";

import { logCacheLoadsTo } from "./cache-timing.ts";
import type { VerifyCallerToken } from "./caller-token-checks.ts";
import {
  createDriverContext,
  type DeadlineProvider,
  type ReportedMeta,
  type UpstreamTotals,
} from "./context.ts";
import { parseEnvelope } from "./envelope.ts";
import { GatewayError, isDeclaredError } from "./errors.ts";
import { type CompiledPath, compilePaths } from "./field-path.ts";
import type { Invocation } from "./invocation.ts";
import { readCallIds } from "./invocation.ts";
import { type GatewayLogger, pickFields } from "./log-fields.ts";
import { resolvePolicy } from "./policy.ts";
import type { CompiledBinding } from "./secure.ts";
import {
  compileBindings,
  fillSecureBindings,
  UNUSABLE_NAME,
} from "./secure.ts";
import type {
  DispatchStep,
  FinishedCallDetails,
  GatewayEvent,
} from "./telemetry.ts";

/** The answers a test user chose from this gateway's mock, by operation. */
export type ChosenAnswers = Readonly<Record<string, string>>;

/**
 * What the handler runs an operation with: a driver's `ExecuteFn`, or a mock's, which also takes the
 * answers the caller chose. They are an argument of their own, not part of the context, so the
 * driver contract says nothing of mocks. A gateway refuses a caller who chose its mock, so a driver
 * is only ever passed none.
 */
export type HandlerExecuteFn = (
  ...args: [...Parameters<ExecuteFn>, chosen: ChosenAnswers]
) => ReturnType<ExecuteFn>;

export interface OperationValidators {
  readonly input: Validator;
  readonly outcomes: Readonly<Record<string, Validator>>;
}

export type AnyOperations = Readonly<Record<string, OperationConfig>>;

// Keyed by the configuration's operations, so a missing or misnamed validator set fails to
// typecheck. What varies per invocation is passed to the handler instead, as its `Invocation`.
export interface HandlerDeps<TOps extends AnyOperations = AnyOperations> {
  readonly validators: { readonly [K in keyof TOps]: OperationValidators };
  // A validator for each thing the gateway may report about an exchange beside its result, by
  // the name it is reported under. Left out by a gateway that reports nothing.
  readonly meta?: Readonly<Record<string, Validator>>;
  readonly execute: HandlerExecuteFn;
  // Verifies the caller token, before anything else is done for the call.
  readonly verifyCallerToken: VerifyCallerToken;
  // Where the handler logs: `createLogger(config.id, environment)` when deployed.
  readonly logger: GatewayLogger;
}

export type GatewayHandler = (
  event: unknown,
  invocation: Invocation,
) => Promise<EnvelopeResponse>;

// What the runtime reads from a configuration: never the driver, which built the executor before
// the handler is created. So a gateway's mock, which has no driver, is created from just this.
export type HandlerConfig<TOps extends AnyOperations = AnyOperations> = Pick<
  GatewayConfig<DriverDefinition, TOps>,
  "id" | "policy" | "operations"
>;

interface CompiledOperation {
  readonly config: OperationConfig;
  readonly input: Validator;
  // A Map, not an object: the outcome name comes from the driver at request time, and an
  // object lookup would find inherited members such as "constructor" and treat them as a
  // validator.
  readonly outcomes: ReadonlyMap<string, Validator>;
  readonly logInput: readonly CompiledPath[];
  readonly logOutput: readonly CompiledPath[];
  readonly secureBindings: readonly CompiledBinding[];
}

function compileOperations(
  config: HandlerConfig,
  validators: Readonly<Record<string, OperationValidators | undefined>>,
): ReadonlyMap<string, CompiledOperation> {
  const opNames = Object.keys(config.operations);
  if (opNames.length === 0) {
    throw new Error("Gateway config must define at least one operation");
  }

  const ops = new Map<string, CompiledOperation>();

  for (const opName of opNames) {
    const opConfig = config.operations[opName];
    if (!opConfig) {
      throw new Error(`Operation "${opName}" missing from config`);
    }
    const opValidators = validators[opName];
    if (!opValidators) {
      throw new Error(`Missing validators for operation "${opName}"`);
    }
    if (typeof opValidators.input !== "function") {
      throw new TypeError(`Missing input validator for operation "${opName}"`);
    }

    const outcomes = new Map<string, Validator>();
    for (const [outcome, validator] of Object.entries(opValidators.outcomes)) {
      if (typeof validator !== "function") {
        throw new TypeError(
          `Outcome "${outcome}" of operation "${opName}" has no validator function`,
        );
      }
      outcomes.set(outcome, validator);
    }
    if (outcomes.size === 0) {
      throw new Error(
        `Operation "${opName}" must have at least one outcome validator`,
      );
    }

    ops.set(opName, {
      config: opConfig,
      input: opValidators.input,
      outcomes,
      logInput: compilePaths(opConfig.log?.input ?? []),
      logOutput: compilePaths(opConfig.log?.output ?? []),
      secureBindings: compileBindings(opConfig.secure),
    });
  }

  return ops;
}

// A Map for the reason the outcomes are one: the name comes from a driver at request time.
function compileMeta(
  validators: Readonly<Record<string, Validator>> | undefined,
): ReadonlyMap<string, Validator> {
  const compiled = new Map<string, Validator>();
  for (const [name, validator] of Object.entries(validators ?? {})) {
    if (typeof validator !== "function") {
      throw new TypeError(`Metadata "${name}" has no validator function`);
    }
    compiled.set(name, validator);
  }
  return compiled;
}

// Whether a validator passed a value: only if it answered `true`, there and then. One that
// answered with a promise would be truthy before it settled, and so pass every value. Codegen
// refuses a schema that compiles to one, and this holds whatever validator a handler is given.
function passes(validator: Validator, data: unknown): boolean {
  const result: unknown = validator(data);
  return result === true;
}

// What of a driver's report a caller and a log may see: what the gateway declared, where it is
// the scalar its schema says. The rest is left out and nothing is said of its value, only of
// where its schema refused it. A report is never a reason to fail a call: what it describes has
// already happened, and one that went wrong is worth less than the answer it rode in with.
function acceptedMeta(
  declared: ReadonlyMap<string, Validator>,
  reported: ReportedMeta,
  refused: (name: string, where: string) => void,
): EnvelopeMeta | undefined {
  const accepted: Record<string, MetaValue> = {};
  for (const [name, validator] of declared) {
    if (!reported.has(name)) continue;
    const value = reported.get(name);
    try {
      if (!isScalar(value)) {
        refused(name, "not a string, a finite number or a boolean");
      } else if (passes(validator, value)) {
        accepted[name] = value;
      } else {
        refused(name, formatValidationErrors(validator.errors));
      }
    } catch {
      refused(name, "its validator failed");
    }
  }
  // A name the gateway does not declare is a driver wired to other schemas. The name is the
  // driver's own vocabulary, not a caller's or an upstream's, so it is safe to say.
  for (const name of reported.keys()) {
    if (!declared.has(name)) refused(name, "the gateway does not declare it");
  }
  return Object.keys(accepted).length > 0 ? accepted : undefined;
}

// Where validation failed, as schema locations. Never the instance path: its segments come from
// the data, so under a dictionary schema they are the payload's own keys, and this message is
// logged. Payload fields reach a log only through the allowlists. The keywords' own messages are
// written from the schema, never from the value, so they stay.
function formatValidationErrors(errors: Validator["errors"]): string {
  if (!errors || errors.length === 0) return "Validation failed";
  return errors
    .map((e) => `${e.schemaPath || "#"}: ${e.message ?? "invalid"}`)
    .join("; ");
}

// Holds what a driver answered to the outcomes its operation declares.
function checkOutcome(
  operation: string,
  outcomes: ReadonlyMap<string, Validator>,
  { outcome, data }: OperationResult,
): void {
  const validator = outcomes.get(outcome);
  if (validator === undefined) {
    // A handler may take the name from the upstream's answer, so it is not repeated here.
    throw new GatewayError(
      "UPSTREAM_CONTRACT_VIOLATION",
      `Unknown outcome for operation "${operation}"`,
    );
  }
  if (!passes(validator, data)) {
    throw new GatewayError(
      "UPSTREAM_CONTRACT_VIOLATION",
      `Outcome "${outcome}" data failed validation for operation "${operation}": ${formatValidationErrors(validator.errors)}`,
    );
  }

  // An outcome's schema admits fields it doesn't name, so nothing before this refuses one that
  // would become the prototype of an object a domain copies it into.
  if (holdsKey(data, UNUSABLE_NAME)) {
    throw new GatewayError(
      "UPSTREAM_CONTRACT_VIOLATION",
      `Outcome "${outcome}" data holds a field named "${UNUSABLE_NAME}" for operation "${operation}"`,
    );
  }
}

// The operation name a failure is logged under, taken from the event rather than the envelope so
// that a request rejected before parsing has one too. It is the caller's string, so it is logged
// only once it has been matched against the configured operations: a recognised name is the
// gateway's own vocabulary and says which contract failed, where an unrecognised one is whatever
// the caller sent, of any length and content, and the envelope that carried it may be malformed
// in every other respect. A Map, so a name such as "constructor" is not found on a prototype.
function loggedOperation(
  event: unknown,
  operations: ReadonlyMap<string, CompiledOperation>,
): string | undefined {
  if (event == null || typeof event !== "object" || !("operation" in event)) {
    return undefined;
  }
  const { operation } = event as Record<string, unknown>;
  return typeof operation === "string" && operations.has(operation)
    ? operation
    : undefined;
}

// Reserve time after the upstream call for outcome validation, logging and the response envelope.
const DEADLINE_SAFETY_MARGIN_MS = 500;

function recordHealthSignal(
  _operation: string | undefined,
  signal: SignalRuling,
): { signal: SignalRuling } {
  // Returns a classification for logging; no health state is updated.
  return { signal };
}

// Compiles once; the returned handler serves every invocation, each with its own deadline and IDs.
export function createHandler<const TOps extends AnyOperations>(
  config: HandlerConfig<TOps>,
  deps: HandlerDeps<TOps>,
): GatewayHandler {
  if (!config.id || typeof config.id !== "string") {
    throw new Error("Gateway config must have a non-empty string id");
  }

  // The generated entry point is JavaScript, so nothing has checked these are there. Without
  // one, every request would fail where this fails once.
  if (typeof deps.execute !== "function") {
    throw new TypeError("Gateway handler has no execute function");
  }
  if (typeof deps.verifyCallerToken !== "function") {
    throw new TypeError("Gateway handler has no verifyCallerToken function");
  }
  if (typeof deps.logger?.child !== "function") {
    throw new TypeError("Gateway handler has no logger");
  }

  const operations = compileOperations(config, deps.validators);
  const declaredMeta = compileMeta(deps.meta);
  const gatewayLogger = deps.logger;

  const policy = resolvePolicy(config.policy);

  let invoked = false;

  return async (event, invocation): Promise<EnvelopeResponse> => {
    const elapsedMs = startTimer();

    const coldStart = !invoked;

    invoked = true;

    const { clientContext, lambdaRequestId, functionVersion } = invocation;

    // Built for this invocation alone, so no ID carries into the next. A verified token adds its
    // own, and every line from the first step holds what is known by then.
    const callLogger = gatewayLogger.child({
      ...readCallIds(clientContext),
      lambdaRequestId,
      functionVersion,
    });

    const upstreamTotals: UpstreamTotals = { callCount: 0, durationMs: 0 };

    const finishedCall = (
      health: Pick<FinishedCallDetails, "signal">,
    ): FinishedCallDetails => ({
      durationMs: elapsedMs(),
      coldStart,
      ...health,
      upstreamMs: upstreamTotals.durationMs,
      upstreamCallCount: upstreamTotals.callCount,
    });

    // The runtime's own record of how far a request got, logged beside the source locations
    // of an undeclared error so the step and the site locate it together.
    let step: DispatchStep = "envelope";
    // Outside the attempt, so what a driver reported before it failed is still to hand.
    const reported: ReportedMeta = new Map();
    // Never throws: what was reported is left out before it fails a call.
    const metaOf = (): { meta?: EnvelopeMeta } => {
      try {
        const meta = acceptedMeta(declaredMeta, reported, (name, reason) => {
          callLogger.warn(
            {
              operation: loggedOperation(event, operations),
              telemetry: {
                event: "gateway_meta_left_out",
                details: { name, reason },
              } satisfies GatewayEvent,
            },
            "Reported metadata left out",
          );
        });
        return meta === undefined ? {} : { meta };
      } catch {
        return {};
      }
    };
    try {
      // Step 1: Parse envelope
      const envelope = parseEnvelope(event);

      // Step 2: Verify the caller token
      step = "token";
      // With the logger, for a read of the keys that fails, which may fail no call.
      const caller = await deps.verifyCallerToken(
        envelope.secure?.token,
        callLogger,
      );

      // A verified token's ID is CloudFront's, so every line from here joins the edge's.
      callLogger.setBindings({
        frontdoorRequestId: caller.tokenId,
        domain: caller.domain,
      });

      // Step 3: Route on operation
      step = "routing";
      const op = operations.get(envelope.operation);
      if (!op) {
        // The name is the caller's and was not one of ours, so it is not repeated here: the
        // code says what happened, and the log leaves the operation out.
        throw new GatewayError("OPERATION_NOT_FOUND", "Unknown operation");
      }

      // Step 4: Fill secure bindings, before validation, so the input is checked as it is sent
      step = "bindings";
      const input = fillSecureBindings(
        op.secureBindings,
        envelope.input,
        caller.claims,
      );

      // Step 5: Validate input
      step = "input";
      if (!passes(op.input, input)) {
        throw new GatewayError(
          "INVALID_INPUT",
          formatValidationErrors(op.input.errors),
        );
      }

      // Step 6: Derive deadline
      step = "deadline";
      const { deadline } = invocation;
      const requestDeadline: DeadlineProvider = {
        remainingMs(): number {
          return Math.max(
            0,
            deadline.remainingMs() - DEADLINE_SAFETY_MARGIN_MS,
          );
        },
      };

      // Step 7: Run pipeline
      step = "execute";

      // The operation has matched a configured one, so it is the configuration's to log.
      const operationLogger = callLogger.child({
        operation: envelope.operation,
      });

      const ctx = createDriverContext(
        policy,
        requestDeadline,
        caller.claims,
        reported,
        operationLogger,
        upstreamTotals,
        op.outcomes,
      );

      const result = await logCacheLoadsTo(operationLogger, () =>
        deps.execute(
          ctx,
          envelope.operation,
          input,
          ownValue(caller.mockAnswers, config.id) ?? {},
        ),
      );

      // Step 8: Validate outcome
      step = "outcome";
      checkOutcome(envelope.operation, op.outcomes, result);

      // Step 9: Record health (success path)
      step = "response";
      const health = recordHealthSignal(envelope.operation, "upstream_success");

      // Step 10: Wrap envelope
      const meta = metaOf();
      callLogger.info(
        {
          operation: envelope.operation,
          input: pickFields(input, op.logInput),
          output: pickFields(result.data, op.logOutput),
          ...meta,
          telemetry: {
            event: "gateway_call_answered",
            details: { outcome: result.outcome, ...finishedCall(health) },
          } satisfies GatewayEvent,
        },
        "response",
      );

      return {
        ok: true as const,
        outcome: result.outcome,
        data: result.data,
        ...meta,
      };
    } catch (err: unknown) {
      const operation = loggedOperation(event, operations);

      if (isDeclaredError(err)) {
        // Step 9: Record health (error path)
        const health = recordHealthSignal(
          operation,
          ERROR_CODES[err.code].signal,
        );

        // As below: the envelope is returned whatever becomes of the log line.
        const meta = metaOf();
        // The gateway's own fault is an error, as an undeclared one is.
        const level = health.signal === "unhandled" ? "error" : "warn";
        try {
          callLogger[level](
            {
              operation,
              ...meta,
              telemetry: {
                event: "gateway_call_refused",
                details: { code: err.code, ...finishedCall(health) },
              } satisfies GatewayEvent,
            },
            err.message,
          );
        } catch {
          // The response still carries the code.
        }
        // Detail is logged above, never returned. What the gateway declared it may report is
        // not detail: it is validated, and a failure is when a caller most needs it.
        return { ok: false as const, error: { code: err.code }, ...meta };
      }

      // Step 9: Record health (unhandled)
      const health = recordHealthSignal(operation, ERROR_CODES.INTERNAL.signal);

      // Nothing declared this error, so nothing about it is known to be safe to log. The
      // envelope is returned whatever happens here; logging must not become a second failure.
      const meta = metaOf();
      try {
        callLogger.error(
          {
            operation,
            ...meta,
            telemetry: {
              event: "gateway_call_failed",
              details: {
                step,
                frames: describeUnexpectedError(err).frames,
                ...finishedCall(health),
              },
            } satisfies GatewayEvent,
          },
          "Unhandled error in dispatcher",
        );
      } catch {
        // The response still carries the code.
      }
      return {
        ok: false as const,
        error: { code: "INTERNAL" as const },
        ...meta,
      };
    }
  };
}
