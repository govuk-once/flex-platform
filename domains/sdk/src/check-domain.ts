// What a domain's configuration is held to as it loads: defineDomain runs it, so it runs wherever
// the configuration is imported, in a domain's tests, its CI and as its function starts. It
// repeats what the types hold, for a configuration that bypassed them, and adds what the types
// cannot see: the domain's name, the key grammar in full, two keys that are one route, an input
// object that takes fields it does not name, a parameter that cannot be read from text, an
// operationId a client generator cannot use or that two routes share. A sealed value's schema is
// held only to not converting its input: see input-rules.ts. Every problem is collected
// before anything is thrown, so one run reports them all.
//
// A handler is checked only to be a function. The route it was typed for exists only in the
// types, which hold it there. A call is checked to name a declared gateway: whether the gateway
// has the operation is checked by createApp, which has the clients, and by the types, which also
// hold the call's input and data to the operation's.

import { isPlatformName } from "@repo/cloudfront-js-utils/is-platform-name";
import { PAYLOAD_FIELD } from "@repo/platform-contract/payload-field";
import { isCamelCase } from "@repo/utils/is-camel-case";
import { isRecord } from "@repo/utils/is-record";
import { ProblemsError } from "@repo/utils/problems-error";
import { ZodObject, ZodType } from "zod";

import {
  NULL_BODY_STATUS_CODES,
  RESPONSE_STATUS_CODES,
  SUCCESS_STATUS_CODES,
} from "./http.ts";
import type { ParameterLocation } from "./input-rules.ts";
import {
  acceptsUndeclaredFields,
  convertedInputProblems,
  NOT_STRICT_PROBLEM,
  parameterTypes,
  strictInputProblems,
} from "./input-rules.ts";
import { parseRouteKey } from "./route-key.ts";
import type { ParsedRouteKey } from "./types.ts";

const DOMAIN_CONFIG_FIELDS: ReadonlySet<string> = new Set([
  "name",
  "description",
  "gateways",
  "routes",
]);

const ROUTE_CONFIG_FIELDS: ReadonlySet<string> = new Set([
  "handler",
  "call",
  "operationId",
  "description",
  "params",
  "query",
  "body",
  "sealed",
  "responses",
]);

const SEALED_FORMS = ["json", "text"];

const RESPONSE_STATUSES: ReadonlySet<string> = new Set(
  RESPONSE_STATUS_CODES.map(String),
);

// The statuses the app reads as an expired token, whatever sent them.
const TOKEN_STATUSES: ReadonlySet<string> = new Set(["401", "403"]);

const SERVER_ERROR_STATUS = /^5\d\d$/;

const ACCEPTED_STATUS_CODES = RESPONSE_STATUS_CODES.join(", ");

const NULL_BODY_STATUSES: ReadonlySet<string> = new Set(
  NULL_BODY_STATUS_CODES.map(String),
);

const SUCCESS_STATUSES: ReadonlySet<string> = new Set(
  SUCCESS_STATUS_CODES.map(String),
);

// The failures the SDK answers a gateway's error with by itself, so the only ones a call route
// declares, each with no body.
const CALL_FAILURE_STATUSES: ReadonlySet<string> = new Set(["404", "429"]);

const CALL_FORM = /^([^.]+)\.([^.]+)$/;

const CALL_RULE = 'must be "<gateway>.<operation>"';

const NAME_RULE =
  "1 to 32 lowercase letters, digits and hyphens, starting with a letter and not ending with a hyphen";

function optionalStringProblems(
  at: string,
  value: unknown,
  problemWith: (text: string) => string | undefined,
): string[] {
  if (value === undefined) return [];

  if (typeof value !== "string")
    return [`${at}: invalid type, must be a string`];

  const problem = problemWith(value);

  return problem === undefined ? [] : [`${at}: ${problem}`];
}

function operationIdProblem(operationId: string): string | undefined {
  return isCamelCase(operationId)
    ? undefined
    : "invalid format, must be camel case letters and digits, starting with a lowercase letter";
}

function descriptionProblem(description: string): string | undefined {
  return description.trim() === ""
    ? "empty, write a description or leave the field out"
    : undefined;
}

function routeAt(key: string): string {
  return `routes[${JSON.stringify(key)}]`;
}

function unknownFields(
  record: Record<string, unknown>,
  known: ReadonlySet<string>,
  at: (field: string) => string,
): string[] {
  return Object.keys(record)
    .filter((field) => !known.has(field))
    .map(
      (field) =>
        `${at(field)}: unknown field, must be one of: ${[...known].join(", ")}`,
    );
}

function paramsProblems(
  at: string,
  params: unknown,
  parsed: ParsedRouteKey | undefined,
): string[] {
  const parameters = parsed?.parameters ?? [];

  if (params === undefined) {
    if (parameters.length === 0) return [];

    const placeholders = parameters.map((parameter) => `{${parameter}}`);

    return [
      `${at}: missing, required by path parameters: ${placeholders.join(", ")}`,
    ];
  }

  if (!(params instanceof ZodObject)) {
    return [`${at}: invalid type, must be an object schema`];
  }

  if (parsed === undefined) return [];

  if (parameters.length === 0) {
    return [`${at}: not allowed, the route key has no path parameters`];
  }

  const keys = Object.keys(params.shape);

  return [
    ...parameterProblems(params, "path", at),
    ...parameters
      .filter((parameter) => !keys.includes(parameter))
      .map(
        (parameter) =>
          `${at}.${parameter}: missing, required by path parameter {${parameter}}`,
      ),
    ...keys
      .filter((key) => !parameters.includes(key))
      .map(
        (key) =>
          `${at}.${key}: unknown path parameter, must be one of: ${parameters.join(", ")}`,
      ),
  ];
}

function parameterProblems(
  schema: ZodObject,
  location: ParameterLocation,
  at: string,
): string[] {
  const result = parameterTypes(schema, location);

  return result.ok ? [] : result.problems.map((problem) => `${at}.${problem}`);
}

function statusProblems(at: string, status: string): string[] {
  if (RESPONSE_STATUSES.has(status)) return [];

  if (TOKEN_STATUSES.has(status)) {
    return [
      `${at}[${status}]: status not allowed, the app treats a ${status} as an expired token`,
    ];
  }

  if (SERVER_ERROR_STATUS.test(status)) {
    return [
      `${at}[${status}]: status not allowed, any handler may return 500, 502, 503 or 504 undeclared`,
    ];
  }

  return [
    `${at}[${status}]: status not allowed, must be one of: ${ACCEPTED_STATUS_CODES}`,
  ];
}

function responsesProblems(at: string, responses: unknown): string[] {
  if (!isRecord(responses)) {
    return [
      `${at}: invalid type, must be an object of schemas keyed by status`,
    ];
  }

  const statuses = Object.entries(responses);

  if (statuses.length === 0)
    return [`${at}: empty, declare at least one status`];

  return statuses.flatMap(([status, schema]) => [
    ...statusProblems(at, status),
    ...(schema === null || schema instanceof ZodType
      ? []
      : [
          `${at}[${status}]: invalid type, must be a schema, or null for no body`,
        ]),
    ...(NULL_BODY_STATUSES.has(status) && schema instanceof ZodType
      ? [`${at}[${status}]: must be null, a ${status} response has no body`]
      : []),
  ]);
}

// One way to read the value, and a schema for it.
function sealedProblems(at: string, sealed: unknown): string[] {
  const forms = `must be an object with one of: ${SEALED_FORMS.join(", ")}`;

  // A schema on its own is an object too, and says nothing of how to read the value.
  if (!isRecord(sealed) || sealed instanceof ZodType) {
    return [`${at}: invalid type, ${forms}`];
  }

  const fields = Object.keys(sealed);

  const [form] = fields;

  if (
    fields.length !== 1 ||
    form === undefined ||
    !SEALED_FORMS.includes(form)
  ) {
    return [`${at}: invalid fields, ${forms}`];
  }

  const schema = sealed[form];

  if (!(schema instanceof ZodType)) {
    return [`${at}.${form}: invalid type, must be a schema`];
  }

  return convertedInputProblems(schema, `${at}.${form}`);
}

function callNameProblems(
  at: string,
  call: unknown,
  gatewayNames: readonly string[],
): string[] {
  if (typeof call !== "string") return [`${at}: invalid type, ${CALL_RULE}`];

  const [, gateway] = CALL_FORM.exec(call) ?? [];

  if (gateway === undefined) return [`${at}: invalid format, ${CALL_RULE}`];

  if (gatewayNames.includes(gateway)) return [];

  return [
    `${at}: gateway ${JSON.stringify(gateway)} not declared, must be one of the domain's gateways${
      gatewayNames.length === 0 ? "" : `: ${gatewayNames.join(", ")}`
    }`,
  ];
}

// One success, whose status every outcome answers with, and failures the SDK can answer with by
// itself.
function callResponsesProblems(at: string, responses: unknown): string[] {
  if (!isRecord(responses)) return [];

  const statuses = Object.keys(responses);

  const successes = statuses.filter((status) => SUCCESS_STATUSES.has(status));

  return [
    ...(successes.length === 1
      ? []
      : [
          `${at}: must declare one success on a call route, one of: ${SUCCESS_STATUS_CODES.join(", ")}`,
        ]),
    ...statuses
      .filter(
        (status) =>
          !SUCCESS_STATUSES.has(status) &&
          !(CALL_FAILURE_STATUSES.has(status) && responses[status] === null),
      )
      .map(
        (status) =>
          `${at}[${status}]: not allowed on a call route, its only failures are 404: null and 429: null`,
      ),
  ];
}

function shapeKeys(schema: unknown): string[] {
  return schema instanceof ZodObject ? Object.keys(schema.shape) : [];
}

// The call's input takes params and query by name, and the body as the payload, so each name
// is given once.
function callInputProblems(
  at: string,
  params: unknown,
  query: unknown,
): string[] {
  const paramKeys = shapeKeys(params);
  const queryKeys = shapeKeys(query);

  return [
    ...queryKeys
      .filter((field) => paramKeys.includes(field))
      .map(
        (field) =>
          `${at}.query.${field}: also in params, a call's input takes each name once`,
      ),
    ...[
      ...paramKeys.map((field) => ["params", field] as const),
      ...queryKeys.map((field) => ["query", field] as const),
    ]
      .filter(([, field]) => field === PAYLOAD_FIELD)
      .map(
        ([part, field]) =>
          `${at}.${part}.${field}: not allowed on a call route, a call takes the body as ${PAYLOAD_FIELD}`,
      ),
  ];
}

function answerProblems(
  at: string,
  route: Record<string, unknown>,
  gatewayNames: readonly string[],
): string[] {
  const hasHandler = Object.hasOwn(route, "handler");
  const hasCall = Object.hasOwn(route, "call");

  if (hasHandler && hasCall) {
    return [`${at}: handler and call both set, a route takes one of them`];
  }

  if (!hasCall) {
    return typeof route.handler === "function"
      ? []
      : [
          hasHandler
            ? `${at}.handler: invalid type, must be a function`
            : `${at}.handler: missing, a route takes a handler or a call`,
        ];
  }

  return [
    ...callNameProblems(`${at}.call`, route.call, gatewayNames),
    ...(route.sealed === undefined
      ? []
      : [
          `${at}.sealed: not allowed on a call route, its value has nowhere to go`,
        ]),
    ...callResponsesProblems(`${at}.responses`, route.responses),
    ...callInputProblems(at, route.params, route.query),
  ];
}

function routeProblems(
  key: string,
  route: unknown,
  parsed: ParsedRouteKey | undefined,
  gatewayNames: readonly string[],
): string[] {
  const at = routeAt(key);

  if (!isRecord(route)) return [`${at}: invalid type, must be an object`];

  const problems = unknownFields(
    route,
    ROUTE_CONFIG_FIELDS,
    (field) => `${at}.${field}`,
  );

  const { operationId, description, params, query, body, sealed, responses } =
    route;

  problems.push(
    ...answerProblems(at, route, gatewayNames),
    ...optionalStringProblems(
      `${at}.operationId`,
      operationId,
      operationIdProblem,
    ),
    ...optionalStringProblems(
      `${at}.description`,
      description,
      descriptionProblem,
    ),
    ...paramsProblems(`${at}.params`, params, parsed),
  );

  // A query's fields are held to how they are read from text, which refuses one that converts its
  // input too, so the object itself is checked only for the fields it takes.
  if (query !== undefined) {
    problems.push(
      ...(query instanceof ZodObject
        ? [
            ...(acceptsUndeclaredFields(query)
              ? [`${at}.query: ${NOT_STRICT_PROBLEM}`]
              : []),
            ...parameterProblems(query, "query", `${at}.query`),
          ]
        : [`${at}.query: invalid type, must be an object schema`]),
    );
  }

  if (body !== undefined) {
    if (!(body instanceof ZodType)) {
      problems.push(`${at}.body: invalid type, must be a schema`);
    } else if (parsed?.method === "GET" || parsed?.method === "DELETE") {
      problems.push(
        `${at}.body: not allowed, a ${parsed.method} route takes no body`,
      );
    } else {
      problems.push(...strictInputProblems(body, `${at}.body`));
    }
  }

  if (sealed !== undefined) {
    problems.push(...sealedProblems(`${at}.sealed`, sealed));
  }

  problems.push(...responsesProblems(`${at}.responses`, responses));

  return problems;
}

// Keys that match the same requests, in the order the configuration declares them.
function keyCollisionProblems(
  parsed: ReadonlyMap<string, ParsedRouteKey>,
): string[] {
  const byPattern = new Map<string, string[]>();

  for (const [key, { pattern }] of parsed) {
    byPattern.set(pattern, [...(byPattern.get(pattern) ?? []), key]);
  }

  return [...byPattern.values()]
    .filter((keys) => keys.length > 1)
    .map(
      (keys) =>
        `routes: duplicate routes, parameter names do not tell apart: ${keyList(keys)}`,
    );
}

function operationIdCollisionProblems(
  routes: readonly (readonly [string, unknown])[],
): string[] {
  const keysById = new Map<string, string[]>();

  for (const [key, route] of routes) {
    const operationId = isRecord(route) ? route.operationId : undefined;

    if (typeof operationId === "string" && isCamelCase(operationId)) {
      keysById.set(operationId, [...(keysById.get(operationId) ?? []), key]);
    }
  }

  return [...keysById]
    .filter(([, keys]) => keys.length > 1)
    .map(
      ([operationId, keys]) =>
        `routes: duplicate operationId ${JSON.stringify(operationId)}, give each route its own: ${keyList(keys)}`,
    );
}

function keyList(keys: readonly string[]): string {
  return keys.map((key) => JSON.stringify(key)).join(", ");
}

export class DomainConfigError extends ProblemsError {
  constructor(problems: readonly string[]) {
    super("The domain's configuration is not valid:", problems);
    // Named here, not from the class, which a bundler may rename: `flex build` knows the error by
    // this name.
    this.name = "DomainConfigError";
  }
}

// Each gateway is a factory from a gateway's client package, which carries the gateway's id. Two
// names for one gateway would give a handler two clients of it, and a test two mocks to choose.
function gatewaysProblems(gateways: unknown): string[] {
  if (gateways === undefined) return [];

  if (!isRecord(gateways)) {
    return [
      "gateways: invalid type, must be an object of gateway client functions, such as { udp: createUdpClient }",
    ];
  }

  const problems: string[] = [];
  const named = new Map<string, string>();

  for (const [name, factory] of Object.entries(gateways)) {
    const at = `gateways[${JSON.stringify(name)}]`;
    const gatewayId: unknown =
      typeof factory === "function"
        ? (Object.getOwnPropertyDescriptor(factory, "gatewayId")
            ?.value as unknown)
        : undefined;

    if (typeof gatewayId !== "string" || gatewayId.length === 0) {
      problems.push(
        `${at}: invalid type, must be the function a gateway's client package exports, such as createUdpClient`,
      );
      continue;
    }

    const first = named.get(gatewayId);
    if (first === undefined) {
      named.set(gatewayId, name);
    } else {
      problems.push(
        `${at}: names the gateway ${JSON.stringify(gatewayId)}, as gateways[${JSON.stringify(first)}] does`,
      );
    }
  }

  return problems;
}

function domainProblems(config: unknown): readonly string[] {
  if (!isRecord(config))
    return ["configuration: invalid type, must be an object"];

  const problems = unknownFields(
    config,
    DOMAIN_CONFIG_FIELDS,
    (field) => field,
  );

  const { name, description, gateways, routes } = config;

  if (typeof name !== "string") {
    problems.push("name: invalid type, must be a string");
  } else if (!isPlatformName(name)) {
    problems.push(`name: invalid format, must be ${NAME_RULE}`);
  }

  problems.push(
    ...optionalStringProblems("description", description, descriptionProblem),
    ...gatewaysProblems(gateways),
  );

  if (!isRecord(routes)) {
    problems.push(
      'routes: invalid type, must be an object of routes keyed "<METHOD> /<version>/<path>"',
    );

    return problems;
  }

  const entries = Object.entries(routes);

  const gatewayNames = isRecord(gateways) ? Object.keys(gateways) : [];

  if (entries.length === 0) {
    problems.push("routes: empty, declare at least one route");
  }

  const parsed = new Map<string, ParsedRouteKey>();

  for (const [key, route] of entries) {
    const result = parseRouteKey(key);

    if (result.ok) {
      parsed.set(key, result.route);
    } else {
      problems.push(
        ...result.problems.map((problem) => `${routeAt(key)}: ${problem}`),
      );
    }

    problems.push(
      ...routeProblems(
        key,
        route,
        result.ok ? result.route : undefined,
        gatewayNames,
      ),
    );
  }

  return [
    ...problems,
    ...keyCollisionProblems(parsed),
    ...operationIdCollisionProblems(entries),
  ];
}

/**
 * Throws a DomainConfigError listing every problem with a domain's configuration, each as the
 * field and the rule it broke.
 */
export function checkDomain(config: unknown): void {
  const problems = domainProblems(config);

  if (problems.length > 0) throw new DomainConfigError(problems);
}
