import { AsyncLocalStorage } from "node:async_hooks";
import { inspect } from "node:util";

import { isRecord } from "@repo/utils/is-record";
import type { DestinationStream, Logger } from "pino";
import pino from "pino";

export type LogLevel = "info" | "warn" | "error";

export type LineFields = Readonly<Record<string, unknown>>;

export const REDACTED = "[redacted]";

// What a handler cannot write through `log`'s fields or `setBindings`, since the SDK writes them,
// and a line with a name twice is read as whichever comes last. This keeps a handler's line from
// being mistaken for the SDK's by accident, not by intent: a child bound with `telemetry` still
// writes it, and a domain's code runs in the SDK's process, so it can write any line it likes. A
// domain's log group is the domain's own word, and the platform's own figures come from what the
// domain cannot write, such as API Gateway's access log and metrics.
const RESERVED_FIELDS: ReadonlySet<string> = new Set([
  "domain",
  "environment",
  "functionVersion",
  "sdkVersion",
  "traceId",
  "frontdoorRequestId",
  "apiRequestId",
  "lambdaRequestId",
  "xrayTraceId",
  "route",
  "callId",
  "telemetry",
]);

// The request being answered, from its route being found, in its schemas, its handler and anything
// they start.
interface CurrentRequest {
  /** The handler's `log`, which `console` writes through. */
  readonly log: Logger;
  /** The caller's token and IDs, in each form a line could hold them. */
  readonly callerValues: readonly string[];
}

const currentRequest = new AsyncLocalStorage<CurrentRequest>();

// Text as JSON writes it inside a string.
function jsonEscaped(text: string): string {
  return JSON.stringify(text).slice(1, -1);
}

// A value as it is, and as JSON or `console` writes it inside other text, where a quote or a
// control character is escaped.
function writtenForms(value: string): readonly string[] {
  return [
    value,
    jsonEscaped(value),
    inspect(value, { maxStringLength: Infinity, colors: false }).slice(1, -1),
  ];
}

/**
 * Runs `run` as the request whose handler logs to `log`. What it or anything it starts writes to
 * `console` goes through `log`, and `callerValues` are replaced in every line.
 */
export function withRequest<Value>(
  log: Logger,
  callerValues: readonly string[],
  run: () => Value,
): Value {
  // An empty value is in every text, and would redact the whole line.
  const forms = [
    ...new Set(
      callerValues.filter((value) => value !== "").flatMap(writtenForms),
    ),
  ];

  return currentRequest.run({ log, callerValues: forms }, run);
}

/** The logger `console` writes through: the current request's, or `fallback` outside one. */
export function currentLogger(fallback: Logger): Logger {
  return currentRequest.getStore()?.log ?? fallback;
}

function redacted(value: unknown, held: readonly string[]): unknown {
  if (typeof value === "string") {
    return held.some((text) => value.includes(text)) ? REDACTED : value;
  }

  if (Array.isArray(value)) {
    return value.map((item: unknown) => redacted(item, held));
  }

  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        redacted(key, held),
        redacted(item, held),
      ]),
    );
  }

  return value;
}

// Each value is replaced as it is and as JSON escapes it. The longest text goes first, so one that
// is part of another never leaves the rest of it behind.
function redactedText(line: string, held: readonly string[]): string {
  return held
    .flatMap((value) => [value, jsonEscaped(value)])
    .sort((left, right) => right.length - left.length)
    .reduce((text, value) => text.replaceAll(value, REDACTED), line);
}

// Redacts the finished line, since a handler can put a value in its message, its fields, or the
// bindings of a child it creates, and only the line holds all three. A line is parsed only when
// one of the values, as written or as JSON escapes it, appears in its text, and is then redacted
// field by field, so a value found inside a number or a key name cannot break the line. A line that
// does not parse has each value replaced as text.
function redactLine(line: string): string {
  const held = currentRequest.getStore()?.callerValues;

  if (held === undefined) return line;

  const found = held.filter(
    (value) => line.includes(value) || line.includes(jsonEscaped(value)),
  );

  if (found.length === 0) return line;

  let parsed: unknown;

  try {
    parsed = JSON.parse(line);
  } catch {
    return redactedText(line, found);
  }

  return `${JSON.stringify(redacted(parsed, found))}\n`;
}

// Synchronous, as Pino's own default is not: Lambda freezes or ends the process between requests,
// and a line still waiting to be written then is delayed, or lost.
function standardOutput(): DestinationStream {
  return pino.destination({ dest: 1, sync: true });
}

export interface LoggerOptions {
  readonly destination?: DestinationStream | undefined;
  /** The environment the function runs in, as its release names it. */
  readonly environment?: string | undefined;
  readonly functionVersion?: string | undefined;
  readonly sdkVersion?: string | undefined;
}

/**
 * Writes lines under the domain's name, as Pino's `name` and as `domain`, the field every part of
 * the platform names a domain by. A line holding a value of the current request's caller has it
 * replaced.
 */
export function createLogger(
  domainName: string,
  {
    destination = standardOutput(),
    environment,
    functionVersion,
    sdkVersion,
  }: LoggerOptions = {},
): Logger {
  const bindings = {
    domain: domainName,
    ...(environment !== undefined && { environment }),
    ...(functionVersion !== undefined && { functionVersion }),
    ...(sdkVersion !== undefined && { sdkVersion }),
  };

  return pino(
    { name: domainName, hooks: { streamWrite: redactLine } },
    destination,
  ).child(bindings);
}

/**
 * What ties a request's lines to the rest of the platform's. `traceId` is the Frontdoor's, sent as
 * `x-correlation-id`. `frontdoorRequestId` is CloudFront's ID for the request, which a gateway logs
 * for each call made with the request's caller token. `apiRequestId` is API Gateway's ID for the
 * request, which the API's access log holds too, with `xrayTraceId`. `lambdaRequestId` is
 * on Lambda's own lines.
 */
export interface RequestIds {
  readonly traceId?: string | undefined;
  readonly frontdoorRequestId?: string | undefined;
  readonly apiRequestId?: string | undefined;
  readonly lambdaRequestId?: string | undefined;
  readonly xrayTraceId?: string | undefined;
}

/** The fields on every line of a request: those it has of its IDs. */
export function requestFields(ids: RequestIds): LineFields {
  return Object.fromEntries(
    Object.entries(ids).filter(([, value]) => value !== undefined),
  );
}

function withoutReservedFields(fields: object): LineFields {
  return Object.fromEntries(
    Object.entries(fields).filter(([key]) => !RESERVED_FIELDS.has(key)),
  );
}

// The request's fields are written by a formatter rather than bound, so what a handler writes
// under any of their names, in a line's fields or with `setBindings`, is dropped. A child the
// handler binds one on writes it, and the request's after it. A child given its own `log`
// formatter replaces this one.
/** A handler's `log`: a child of `logger` whose every line holds the request's `fields`. */
export function createRequestLogger(
  logger: Logger,
  fields: LineFields,
): Logger {
  return logger.child(
    {},
    {
      formatters: {
        bindings: withoutReservedFields,
        log: (line) => ({ ...withoutReservedFields(line), ...fields }),
      },
    },
  );
}
