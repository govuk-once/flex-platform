// A domain's requests, answered: the caller is read, the route found, its inputs read and
// validated, its handler run, and what it returned checked against the route. Reading the inputs,
// the handler and the check each race the deadline, and a handler is never called once it has
// passed. The first step that answers ends the request. Nothing throws out of `handle`: an
// unexpected error is a 500. The caller token is read before routing, as a gateway and the
// Frontdoor read it, so a request without one learns nothing of the routes.
//
// Every request gets exactly one line from the SDK, at the level its outcome gives: `info` for an
// answer the route declares, `warn` for a refusal or a failure the SDK understands, and `error` for
// the domain's code being wrong, its handler or a schema that throws, or for a failure of the SDK
// itself. Its subject and its telemetry event name which, and the event's details hold the status,
// the duration and anything else the outcome has. The line holds fixed text and values the
// configuration or the platform set. Never a value from a request, a response or an error's message.

import type { InvocationFailure } from "@govuk-once/flex-gateway-client";
import { GatewayInvocationError } from "@govuk-once/flex-gateway-client";
import type {
  CallResult,
  SettledCall,
} from "@govuk-once/flex-gateway-client/caller";
import { withCallerContext } from "@govuk-once/flex-gateway-client/caller";
import { isJsonContentType } from "@repo/cloudfront-js-utils/is-json-content-type";
import { isPlainPath } from "@repo/cloudfront-js-utils/is-plain-path";
import type { Telemetry } from "@repo/cloudfront-js-utils/log-telemetry";
import {
  CALLER_TOKEN_HEADER,
  CORRELATION_ID_HEADER,
  UNSEALED_HEADER,
} from "@repo/platform-contract/headers";
import { describeUnexpectedError } from "@repo/utils/describe-unexpected-error";
import { isTraceId } from "@repo/utils/is-trace-id";
import { ownValue } from "@repo/utils/own-value";
import { routeMatcher } from "@repo/utils/route-matcher";
import type { Logger } from "pino";
import type { ZodType } from "zod";

import { checkDomain, DomainConfigError } from "../check-domain.ts";
import type { ServerErrorStatusCode } from "../http.ts";
import type { ClientFactory, DomainConfig } from "../types.ts";
import type { CallerToken } from "./caller-token.ts";
import { readCallerToken } from "./caller-token.ts";
import type {
  CompiledRoute,
  DomainGateway,
  HandlerArgument,
} from "./compile-route.ts";
import { compileRoute, operationProblems } from "./compile-route.ts";
import type { DeadlineOutcome } from "./deadline.ts";
import { ANSWER_MARGIN_MS, runBeforeDeadline } from "./deadline.ts";
import type {
  LineFields,
  LoggerOptions,
  LogLevel,
  RequestIds,
} from "./logging.ts";
import {
  createLogger,
  createRequestLogger,
  requestFields,
  withRequest,
} from "./logging.ts";
import type { SentParameters } from "./parameter-reader.ts";
import { parseJson, pathParameters } from "./request-input.ts";
import type { PlatformErrorStatus } from "./responses.ts";
import { refusalResponse } from "./responses.ts";
import { responseFor } from "./result.ts";
import { runSchema } from "./run-schema.ts";
import type {
  DomainEvent,
  DomainEventName,
  InputRefusal,
  RequestPart,
} from "./telemetry.ts";
import { unsealedText } from "./unsealed.ts";

/** A request, as whatever received it hands it on. */
export interface AppRequest {
  readonly method: string;
  /** As the caller sent it: still percent-encoded, and never resolved. */
  readonly path: string;
  readonly query: SentParameters;
  /** Each header under its name in lower case. */
  readonly headers: ReadonlyMap<string, string>;
  /** Empty when the request has none. */
  readonly body: string;
}

/** What a request is answered within. */
export interface AppContext extends Omit<
  RequestIds,
  "traceId" | "frontdoorRequestId"
> {
  readonly remainingTimeMs: number;
  readonly coldStart: boolean;
}

export interface App {
  /** `readRequest` is called once, and may throw: the request is then answered with a 500. */
  handle(readRequest: () => AppRequest, context: AppContext): Promise<Response>;
  /** The logger every line is written through, for what `console` writes. */
  readonly logger: Logger;
}

// A destination rather than a logger, so every line goes through the logger createLogger builds,
// and its redaction cannot be left out.
export type CreateAppOptions = LoggerOptions;

interface Outcome {
  readonly level: LogLevel;
  readonly message: string;
  readonly response: Response;
  readonly telemetry: DomainEvent;
}

interface RequestContext {
  readonly callerToken: CallerToken | undefined;
  readonly traceId: string | undefined;
  readonly receivedAt: number;
  readonly deadline: number;
  readonly fields: LineFields;
}

// What answered the request, and the route that took it, once one did.
interface RoutedOutcome {
  readonly outcome: Outcome;
  readonly routeKey?: string;
}

// A request read from what arrived, with its trace ID and its caller token, or what answers one
// that cannot be read.
type ReceivedRequest =
  | {
      readonly ok: true;
      readonly request: AppRequest;
      readonly traceId: string | undefined;
      readonly callerToken: CallerToken | undefined;
    }
  | { readonly ok: false; readonly outcome: Outcome };

// What a handler is given of the request: the parts its route declares, read and validated.
type HandlerInput = Readonly<Record<string, unknown>>;

// A part of the request, read: under its name when the route declares it, or what answers the
// request instead, a refusal or its schema's failure.
type ReadPart =
  | { readonly ok: true; readonly input: HandlerInput }
  | { readonly ok: false; readonly outcome: Outcome };

const NOTHING_READ: ReadPart = { ok: true, input: {} };

const INPUT_REFUSALS: Readonly<Record<InputRefusal, string>> = {
  undeclared: "not declared by the route",
  not_one_segment: "does not decode to one segment",
  missing: "missing",
  content_type: "content type is not JSON",
  malformed: "malformed JSON",
  too_deep: "nested too deeply",
  proto_key: "holds a __proto__ key",
  not_text: "not UTF-8 text",
  invalid: "rejected by its schema",
};

function refusal(
  status: PlatformErrorStatus,
  message: string,
  telemetry: DomainEvent,
  headers: HeadersInit = {},
): Outcome {
  return {
    level: "warn",
    message,
    response: refusalResponse(status, headers),
    telemetry,
  };
}

// A refusal is the request's mistake. A failure is the domain's code being wrong, or code that
// threw, which is logged by where it was thrown, never by what it says.
function failure(message: string, telemetry: DomainEvent): Outcome {
  return { ...refusal(500, message, telemetry), level: "error" };
}

function refusedPart(
  part: RequestPart,
  reason: InputRefusal,
  status: PlatformErrorStatus = 400,
): ReadPart {
  return {
    ok: false,
    outcome: refusal(status, `${part}: refused, ${INPUT_REFUSALS[reason]}`, {
      event: "domain_input_rejected",
      details: { part, reason },
    }),
  };
}

function traceIdOf({ headers }: AppRequest): string | undefined {
  const sent = headers.get(CORRELATION_ID_HEADER);

  if (sent === undefined || !isTraceId(sent)) return undefined;

  return sent;
}

async function validatedPart(
  part: RequestPart,
  schema: ZodType,
  value: unknown,
): Promise<ReadPart> {
  const result = await runSchema(schema, value);

  if (result.kind === "failed") {
    return {
      ok: false,
      outcome: failure(`${part}: failed, its schema threw`, {
        event: "domain_schema_failed",
        details: { part, frames: describeUnexpectedError(result.error).frames },
      }),
    };
  }

  if (result.kind === "refused") return refusedPart(part, "invalid");

  return { ok: true, input: { [part]: result.data } };
}

// A query on a route without one is refused rather than ignored, so a route can declare one later
// without changing what an existing request means. A body is held to the same rule.
async function readQuery(
  route: CompiledRoute,
  sent: SentParameters,
): Promise<ReadPart> {
  const { query } = route;

  if (query === undefined) {
    return sent.size === 0 ? NOTHING_READ : refusedPart("query", "undeclared");
  }

  return validatedPart("query", query.schema, query.read(sent));
}

async function readParams(
  route: CompiledRoute,
  matched: ReadonlyMap<string, string>,
): Promise<ReadPart> {
  const { params } = route;

  if (params === undefined) return NOTHING_READ;

  const decoded = pathParameters(matched);

  if (decoded === undefined) return refusedPart("params", "not_one_segment");

  return validatedPart("params", params.schema, params.read(decoded));
}

async function readBody(
  route: CompiledRoute,
  { headers, body: text }: AppRequest,
): Promise<ReadPart> {
  const { body } = route;

  if (body === undefined) {
    return text === "" ? NOTHING_READ : refusedPart("body", "undeclared");
  }

  if (text === "") return refusedPart("body", "missing");

  if (!isJsonContentType(headers.get("content-type"))) {
    return refusedPart("body", "content_type", 415);
  }

  const json = parseJson(text);

  if (!json.ok) return refusedPart("body", json.reason);

  return validatedPart("body", body, json.value);
}

// An unsealed value on a route without one is refused, as a body is. The value is read as the
// route declares, and its schema validates it.
async function readUnsealed(
  route: CompiledRoute,
  { headers }: AppRequest,
): Promise<ReadPart> {
  const { sealed } = route;

  const sent = headers.get(UNSEALED_HEADER);

  if (sealed === undefined) {
    return sent === undefined
      ? NOTHING_READ
      : refusedPart("unsealed", "undeclared");
  }

  if (sent === undefined) return refusedPart("unsealed", "missing");

  const read = unsealedText(sent);

  if (!read.ok) {
    return read.reason === "unreadable"
      ? {
          ok: false,
          outcome: refusal(500, "unsealed: failed to read its header", {
            event: "domain_unsealed_unreadable",
            details: {},
          }),
        }
      : refusedPart("unsealed", "not_text");
  }

  if (sealed.form === "text") {
    return validatedPart("unsealed", sealed.schema, read.text);
  }

  const json = parseJson(read.text);

  if (!json.ok) return refusedPart("unsealed", json.reason);

  return validatedPart("unsealed", sealed.schema, json.value);
}

async function readInput(
  route: CompiledRoute,
  request: AppRequest,
  matched: ReadonlyMap<string, string>,
): Promise<ReadPart> {
  const query = await readQuery(route, request.query);

  if (!query.ok) return query;

  const params = await readParams(route, matched);

  if (!params.ok) return params;

  const body = await readBody(route, request);

  if (!body.ok) return body;

  const unsealed = await readUnsealed(route, request);

  if (!unsealed.ok) return unsealed;

  return {
    ok: true,
    input: {
      ...query.input,
      ...params.input,
      ...body.input,
      ...unsealed.input,
    },
  };
}

interface HandlerContext {
  readonly gateways: Readonly<Record<string, object>>;
  readonly token: string;
  readonly mockGateways: readonly string[];
  readonly traceId: string | undefined;
  readonly deadline: number;
  readonly log: Logger;
  readonly onCallSettled: (call: SettledCall) => void;
}

// The handler's own failures are caught around it alone, so a response schema that throws is
// never taken for the handler's.
async function runHandler(
  route: CompiledRoute,
  input: HandlerInput,
  {
    gateways,
    token,
    mockGateways,
    traceId,
    deadline,
    log,
    onCallSettled,
  }: HandlerContext,
): Promise<Outcome> {
  const caller = {
    deadline,
    secure: { token },
    mockGateways,
    ...(traceId !== undefined && { traceId }),
    onCallSettled,
  };

  let settled: DeadlineOutcome<unknown>;

  try {
    settled = await runBeforeDeadline(deadline, (signal) =>
      withCallerContext(caller, () =>
        route.handler({
          ...input,
          signal,
          log,
          gateways,
        } satisfies HandlerArgument),
      ),
    );
  } catch (error: unknown) {
    if (error instanceof GatewayInvocationError) {
      const { reason, gateway, operation } = error;

      const status = ownValue(INVOCATION_FAILURE_STATUSES, reason);

      if (status !== undefined) {
        return refusal(
          status,
          "gateway: call failed, uncaught by the handler",
          {
            event: "domain_gateway_call_uncaught",
            details: { reason, gateway, operation },
          },
        );
      }
    }

    return failure("handler: threw an unexpected error", {
      event: "domain_handler_failed",
      details: { frames: describeUnexpectedError(error).frames },
    });
  }

  if (settled.timedOut) {
    return refusal(504, "handler: passed the request's deadline", {
      event: "domain_deadline_passed",
      details: { step: "handler" },
    });
  }

  const result = settled.value;

  const responded = await runBeforeDeadline(deadline, () =>
    responseFor(route.responses, result),
  );

  if (responded.timedOut) {
    return refusal(504, "response: passed the request's deadline", {
      event: "domain_deadline_passed",
      details: { step: "response" },
    });
  }

  const checked = responded.value;

  if (checked.kind === "failed") {
    return failure("response: failed, its schema threw", {
      event: "domain_schema_failed",
      details: {
        part: "response",
        frames: describeUnexpectedError(checked.error).frames,
      },
    });
  }

  // A call route's result is the SDK's own, so a problem with it is the gateway's data, which its
  // response's schema refused. Nothing of the data is logged.
  if (checked.kind === "problem" && route.call !== undefined) {
    return refusal(502, "gateway: answered with data its route refuses", {
      event: "domain_gateway_data_refused",
      details: { problem: checked.problem, ...route.call },
    });
  }

  if (checked.kind === "problem") {
    return failure("handler: returned a result its route does not allow", {
      event: "domain_result_invalid",
      details: { problem: checked.problem },
    });
  }

  const { response, serverError } = checked;

  if (serverError) {
    return {
      level: "warn",
      message: "handler: returned a server error",
      response,
      telemetry: { event: "domain_request_server_error", details: {} },
    };
  }

  return {
    level: "info",
    message: "request: answered by its route",
    response,
    telemetry: { event: "domain_request_answered", details: {} },
  };
}

function logOutcome(
  logger: Logger,
  { level, message, telemetry: { event, details } }: Outcome,
  lineFields: LineFields,
  outcomeDetails: LineFields,
): void {
  try {
    logger[level](
      {
        ...lineFields,
        telemetry: {
          event,
          details: { ...outcomeDetails, ...details },
        } satisfies Telemetry<DomainEventName>,
      },
      message,
    );
  } catch {
    // The response is sent whatever becomes of its log line.
  }
}

function callMessage(result: CallResult): string {
  if ("outcome" in result) return "gateway: call answered";
  if ("code" in result) return "gateway: call answered with an error";
  return "gateway: call failed";
}

// Written through `logger`, since a handler's `log` drops `telemetry`.
function gatewayCallLogger(
  logger: Logger,
  lineFields: LineFields,
  receivedAt: number,
): (call: SettledCall) => void {
  return ({ gateway, operation, callId, startedAt, durationMs, result }) => {
    logger["outcome" in result ? "info" : "warn"](
      {
        ...lineFields,
        callId,
        telemetry: {
          event: "domain_gateway_called",
          details: {
            gateway,
            operation,
            startMs: startedAt - receivedAt,
            durationMs,
            ...result,
          },
        } satisfies DomainEvent,
      },
      callMessage(result),
    );
  };
}

// The answer to a gateway call that did not answer, which a handler let through. The client's
// deadline is the request's, so a call that ran out of time is the request's timeout. A function
// that failed, or answered with something other than a response, is the gateway's fault. A call
// Lambda refused, or one the handler abandoned, is the domain's own.
const INVOCATION_FAILURE_STATUSES: Readonly<
  Record<InvocationFailure, ServerErrorStatusCode>
> = {
  timed_out: 504,
  function_error: 502,
  invalid_response: 502,
  invoke_failed: 500,
  aborted: 500,
};

// An error nothing else answered for: a failure of the SDK itself, since the domain's code, its
// schemas and its handler, is caught where it runs.
function sdkFailure(error: unknown): Outcome {
  return failure("sdk: failed while answering the request", {
    event: "domain_failed",
    details: { frames: describeUnexpectedError(error).frames },
  });
}

// The caller token is read before anything is answered, so a refusal before routing still holds
// the Frontdoor request ID.
function receive(readRequest: () => AppRequest): ReceivedRequest {
  try {
    const request = readRequest();

    return {
      ok: true,
      request,
      traceId: traceIdOf(request),
      callerToken: readCallerToken(request.headers.get(CALLER_TOKEN_HEADER)),
    };
  } catch (error: unknown) {
    return { ok: false, outcome: sdkFailure(error) };
  }
}

function passedBeforeHandler(): Outcome {
  return refusal(504, "request: passed its deadline before its handler ran", {
    event: "domain_deadline_passed",
    details: { step: "before_handler" },
  });
}

/** A domain's configuration as the app runs it, with each gateway's client factory, or its mock. */
export type AppDomain = Omit<DomainConfig, "gateways"> & {
  readonly gateways?: Readonly<Record<string, ClientFactory>>;
};

/**
 * Answers a domain's requests. The configuration is checked and its routes compiled now, as the
 * function loads, so one that never passed through defineDomain is refused all the same.
 */
export function createApp(
  domain: AppDomain,
  options: CreateAppOptions = {},
): App {
  checkDomain(domain);

  const logger = createLogger(domain.name, options);

  // One client for each gateway, made once and shared by every request. A client reads its
  // environment on its first call, not as it is made. Made before the routes are compiled, since a
  // call route is compiled to its client's function.
  const declared = new Map<string, DomainGateway>(
    Object.entries(domain.gateways ?? {}).map(([name, create]) => [
      name,
      { gatewayId: create.gatewayId, client: create() },
    ]),
  );

  const gateways = Object.fromEntries(
    [...declared].map(([name, { client }]) => [name, client]),
  );

  const problems = operationProblems(domain.routes, declared);

  if (problems.length > 0) throw new DomainConfigError(problems);

  const routes = Object.entries(domain.routes).map(([key, route]) =>
    compileRoute(key, route, declared),
  );

  const matchRoute = routeMatcher(routes);

  async function respond(
    request: AppRequest,
    { callerToken, traceId, receivedAt, deadline, fields }: RequestContext,
  ): Promise<RoutedOutcome> {
    if (!Number.isFinite(deadline)) throw new TypeError("no finite deadline");

    if (callerToken === undefined) {
      return {
        outcome: refusal(500, "caller: failed to read caller token", {
          event: "domain_caller_token_unreadable",
          details: {},
        }),
      };
    }

    const { token, pairwiseId, pushId, mockGateways } = callerToken;

    // Checked before routing, as the Frontdoor checks it, so a path that could be read as another
    // reaches no handler.
    if (!isPlainPath(request.path)) {
      return {
        outcome: refusal(400, "request: refused, its path is not plain", {
          event: "domain_path_rejected",
          details: {},
        }),
      };
    }

    const matched = matchRoute(request.method, request.path);

    if (matched.kind === "none") {
      return {
        outcome: refusal(404, "route: none matches the path", {
          event: "domain_route_unknown",
          details: {},
        }),
      };
    }

    if (matched.kind === "method") {
      const allow = { allow: matched.allowed.join(", ") };

      return {
        outcome: refusal(
          405,
          "route: none for the method on this path",
          { event: "domain_method_rejected", details: {} },
          allow,
        ),
      };
    }

    const { route, params } = matched;

    const routeKey = route.key;

    const lineFields = { ...fields, route: routeKey };

    const log = createRequestLogger(logger, lineFields);

    const onCallSettled = gatewayCallLogger(logger, lineFields, receivedAt);

    async function answer(): Promise<Outcome> {
      const reading = await runBeforeDeadline(deadline, () =>
        readInput(route, request, params),
      );

      if (reading.timedOut) return passedBeforeHandler();

      const read = reading.value;

      if (!read.ok) return read.outcome;

      // The input can be read in time with none left, and a handler is never called after it.
      if (Date.now() >= deadline) return passedBeforeHandler();

      return runHandler(route, read.input, {
        gateways,
        token,
        mockGateways,
        traceId,
        deadline,
        log,
        onCallSettled,
      });
    }

    // Caught here as well as in `handle`, so a failure once a route is found keeps the route on its
    // line. The domain's schemas run within the request too, since a response's is given what the
    // handler returned, which can hold the caller's IDs.
    try {
      const outcome = await withRequest(
        log,
        [token, pairwiseId, pushId],
        answer,
      );

      return { outcome, routeKey };
    } catch (error: unknown) {
      return { outcome: sdkFailure(error), routeKey };
    }
  }

  return {
    logger,
    async handle(
      readRequest,
      {
        remainingTimeMs,
        coldStart,
        apiRequestId,
        lambdaRequestId,
        xrayTraceId,
      },
    ) {
      const receivedAt = Date.now();

      // Taken as the request arrives, as `remainingTimeMs` was measured, so the time spent reading
      // the request counts against it once.
      const deadline = receivedAt + remainingTimeMs - ANSWER_MARGIN_MS;

      const received = receive(readRequest);

      const { traceId, callerToken } = received.ok
        ? received
        : { traceId: undefined, callerToken: undefined };

      const fields = requestFields({
        traceId,
        frontdoorRequestId: callerToken?.frontdoorRequestId,
        apiRequestId,
        lambdaRequestId,
        xrayTraceId,
      });

      let routed: RoutedOutcome;

      try {
        routed = received.ok
          ? await respond(received.request, {
              callerToken,
              traceId,
              receivedAt,
              deadline,
              fields,
            })
          : { outcome: received.outcome };
      } catch (error: unknown) {
        routed = { outcome: sdkFailure(error) };
      }

      const { outcome, routeKey } = routed;

      const { response } = outcome;

      if (traceId !== undefined) {
        response.headers.set(CORRELATION_ID_HEADER, traceId);
      }

      logOutcome(
        logger,
        outcome,
        {
          ...fields,
          ...(routeKey === undefined ? {} : { route: routeKey }),
        },
        {
          status: response.status,
          durationMs: Date.now() - receivedAt,
          coldStart,
        },
      );

      return response;
    },
  };
}
