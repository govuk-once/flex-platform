// A route's configuration read once, as the function loads, into what each request needs. The
// configuration has passed checkDomain, and its calls operationProblems, so a problem here is a
// bug in the SDK, and throws.
//
// A call route is compiled to a handler of its own, which the SDK runs as it runs any other, so
// the deadline, the caller context and the call's line come with it. It builds the operation's
// input from the route's params and query by name, and its body as the payload. It returns a
// gateway's error envelope as it was answered, and a success as the route's one success status,
// with the data as its body, or none when the status is declared `null`.

import { PAYLOAD_FIELD } from "@repo/platform-contract/payload-field";
import { isRecord } from "@repo/utils/is-record";
import { ownValue } from "@repo/utils/own-value";
import type { Routable } from "@repo/utils/route-matcher";
import type { ZodObject, ZodType } from "zod";

import { SUCCESS_STATUS_CODES } from "../http.ts";
import type { ParameterLocation } from "../input-rules.ts";
import { parameterTypes } from "../input-rules.ts";
import { parseRouteKey } from "../route-key.ts";
import type { RouteConfig, SealedConfig } from "../types.ts";
import type { ReadParameters, SentParameters } from "./parameter-reader.ts";
import { createParameterReader } from "./parameter-reader.ts";
import type { ResponseSchemas } from "./result.ts";
import { responseSchemas } from "./result.ts";

export interface CompiledParameters {
  readonly schema: ZodObject;
  readonly read: (sent: SentParameters) => ReadParameters;
}

/** What the runtime calls a route's handler with: the parts its route declares, and the rest. */
export interface HandlerArgument {
  readonly [field: string]: unknown;
  readonly signal: AbortSignal;
}

// A handler as the runtime calls it. Its own type is held to its route by the configuration's
// types.
type RouteHandler = (context: HandlerArgument) => unknown;

// The configuration types a handler as `object` (see RouteConfig), and checkDomain has refused
// anything but a function, so this only narrows what is already true.
function isRouteHandler(value: unknown): value is RouteHandler {
  return typeof value === "function";
}

/** A gateway the domain declares, by the name the configuration gives it. */
export interface DomainGateway {
  readonly gatewayId: string;
  readonly client: object;
}

export type DomainGatewayMap = ReadonlyMap<string, DomainGateway>;

/** The gateway and the operation a call route answers with, by the gateway's id. */
export interface CompiledCall {
  readonly gateway: string;
  readonly operation: string;
}

type OperationFunction = (input: unknown) => unknown;

interface ResolvedCall extends CompiledCall {
  readonly operationFunction: OperationFunction;
}

// A client's function, as its gateway client package makes it.
function isOperationFunction(value: unknown): value is OperationFunction {
  return typeof value === "function";
}

// The client's function for the operation a call names, read as an own property, since the name
// is the configuration's, or undefined if the gateway has no such operation.
function resolveCall(
  call: string,
  gateways: DomainGatewayMap,
): ResolvedCall | undefined {
  const dot = call.indexOf(".");
  const gateway = dot < 0 ? undefined : gateways.get(call.slice(0, dot));

  if (gateway === undefined) return undefined;

  const { gatewayId, client } = gateway;
  const operation = call.slice(dot + 1);

  const operationFunction: unknown = Object.hasOwn(client, operation)
    ? Reflect.get(client, operation)
    : undefined;

  return isOperationFunction(operationFunction)
    ? { gateway: gatewayId, operation, operationFunction }
    : undefined;
}

/**
 * Each call that names an operation its gateway does not have, as `<field>: <problem>`. Only the
 * clients know their operations, so this is checked once they are made.
 */
export function operationProblems(
  routes: Readonly<Record<string, RouteConfig>>,
  gateways: DomainGatewayMap,
): string[] {
  return Object.entries(routes).flatMap(([key, { call }]) => {
    if (call === undefined || resolveCall(call, gateways) !== undefined) {
      return [];
    }

    const dot = call.indexOf(".");
    const gateway = JSON.stringify(call.slice(0, dot));
    const operation = JSON.stringify(call.slice(dot + 1));

    return [
      `routes[${JSON.stringify(key)}].call: operation ${operation} not found, gateway ${gateway} has no such operation`,
    ];
  });
}

const SUCCESS_STATUSES: ReadonlySet<number> = new Set(SUCCESS_STATUS_CODES);

function callHandler(
  key: string,
  { operationFunction }: ResolvedCall,
  route: RouteConfig,
): RouteHandler {
  const success = Object.entries(route.responses).find(([status]) =>
    SUCCESS_STATUSES.has(Number(status)),
  );

  if (success === undefined) {
    throw new TypeError(
      `routes[${JSON.stringify(key)}]: no success status for its call`,
    );
  }

  const [declared, schema] = success;
  const status = Number(declared);
  const takesBody = route.body !== undefined;

  return async ({ params, query, body }) => {
    const input = {
      ...(isRecord(params) ? params : {}),
      ...(isRecord(query) ? query : {}),
      ...(takesBody ? { [PAYLOAD_FIELD]: body } : {}),
    };

    // Called without the request's signal. The client already stops at the request's deadline,
    // and the signal aborts at the same moment, which the client would log as an abandoned call
    // rather than a timeout.
    const answer: unknown = await operationFunction(input);

    // An error envelope is returned as it is, and the SDK answers it by its code.
    if (!isRecord(answer) || ownValue(answer, "ok") !== true) return answer;

    return schema === null || schema === undefined
      ? { status }
      : { status, body: ownValue(answer, "data") };
  };
}

/** How a route reads the value the Frontdoor unsealed for it, and its schema. */
export interface CompiledSealed {
  readonly form: "json" | "text";
  readonly schema: ZodType;
}

export interface CompiledRoute extends Routable {
  readonly key: string;
  readonly handler: RouteHandler;
  /** For a call route, what it calls. */
  readonly call?: CompiledCall;
  readonly params?: CompiledParameters;
  readonly query?: CompiledParameters;
  readonly body?: ZodType;
  readonly sealed?: CompiledSealed;
  readonly responses: ResponseSchemas;
}

function compileSealed(sealed: SealedConfig): CompiledSealed {
  return sealed.json === undefined
    ? { form: "text", schema: sealed.text }
    : { form: "json", schema: sealed.json };
}

function compileParameters(
  schema: ZodObject | undefined,
  location: ParameterLocation,
  key: string,
): CompiledParameters | undefined {
  if (schema === undefined) return undefined;

  const result = parameterTypes(schema, location);

  if (!result.ok) {
    throw new TypeError(
      `routes[${JSON.stringify(key)}]: failed to read ${location} parameters`,
    );
  }

  return { schema, read: createParameterReader(result.types) };
}

// The route's handler, or the one its call is compiled to.
function routeAnswer(
  key: string,
  route: RouteConfig,
  gateways: DomainGatewayMap,
): { readonly handler: RouteHandler; readonly call?: CompiledCall } {
  if (route.call === undefined) {
    if (!isRouteHandler(route.handler)) {
      throw new TypeError(
        `routes[${JSON.stringify(key)}]: handler is not a function`,
      );
    }

    return { handler: route.handler };
  }

  const resolved = resolveCall(route.call, gateways);

  if (resolved === undefined) {
    throw new TypeError(
      `routes[${JSON.stringify(key)}]: call names no gateway's operation`,
    );
  }

  const { gateway, operation } = resolved;

  return {
    handler: callHandler(key, resolved, route),
    call: { gateway, operation },
  };
}

export function compileRoute(
  key: string,
  route: RouteConfig,
  gateways: DomainGatewayMap = new Map(),
): CompiledRoute {
  const parsed = parseRouteKey(key);

  if (!parsed.ok) {
    throw new TypeError(`routes[${JSON.stringify(key)}]: invalid route key`);
  }

  const { params, query, body, sealed, responses } = route;

  const { handler, call } = routeAnswer(key, route, gateways);

  const compiledParams = compileParameters(params, "path", key);
  const compiledQuery = compileParameters(query, "query", key);

  return {
    key,
    method: parsed.route.method,
    path: key.slice(key.indexOf(" ") + 1),
    handler,
    ...(call === undefined ? {} : { call }),
    ...(compiledParams === undefined ? {} : { params: compiledParams }),
    ...(compiledQuery === undefined ? {} : { query: compiledQuery }),
    ...(body === undefined ? {} : { body }),
    ...(sealed === undefined ? {} : { sealed: compileSealed(sealed) }),
    responses: responseSchemas(responses),
  };
}
