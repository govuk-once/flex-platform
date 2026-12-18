import type { ServedMethod } from "@repo/platform-contract/served-methods";
import type { ZodObject, ZodType } from "zod";

import type { ResponseStatusCode } from "./http.ts";

export type RouteKey = `${ServedMethod} /v${number}/${string}`;

// "DELETE" from "DELETE /v1/todos/{id}".
export type MethodOf<Key extends string> =
  Key extends `${infer Method} ${string}` ? Method : never;

/** A route key read into its parts. */
export interface ParsedRouteKey {
  readonly method: ServedMethod;
  readonly parameters: readonly string[];
  // The key with every parameter's name blanked, so two keys that match the same requests
  // compare equal: `GET /v1/todos/{id}` and `GET /v1/todos/{todoId}` are one route.
  readonly pattern: string;
}

export type RouteKeyResult =
  | { readonly ok: true; readonly route: ParsedRouteKey }
  | { readonly ok: false; readonly problems: readonly string[] };

/**
 * How a route reads the value the Frontdoor unsealed for it: as JSON, or as text. Either way the
 * schema validates what was read.
 */
export type SealedConfig =
  | { readonly json: ZodType; readonly text?: never }
  | { readonly text: ZodType; readonly json?: never };

export interface RouteConfig {
  // Not a function type: checking a handler against one would read its signature, and so the
  // registered configuration, while the configuration's own type is still being worked out.
  // HandlerCheck holds it to the route's key instead. A route has a handler or a call, never both:
  // the refined types and checkDomain hold it to one.
  readonly handler?: object;
  /** The one gateway operation the route answers with, as `"<gateway>.<operation>"`. */
  readonly call?: string;
  readonly operationId?: string;
  readonly description?: string;
  readonly params?: ZodObject;
  readonly query?: ZodObject;
  readonly body?: ZodType;
  readonly sealed?: SealedConfig;
  readonly responses: {
    readonly [Status in ResponseStatusCode]?: ZodType | null;
  };
}

export type DomainRoutes = Readonly<Record<string, RouteConfig>>;

/** A function that creates a gateway's client, carrying the gateway's id. */
export interface ClientFactory {
  (): object;
  readonly gatewayId: string;
}

/**
 * A gateway's mock, as its factory's `mock` loads it: a function that creates a client answering
 * in process, from the gateway's fixtures, carrying, as `answers`, every answer a test may choose,
 * by operation.
 */
export interface GatewayMock extends ClientFactory {
  readonly answers: Readonly<Record<string, readonly string[]>>;
}

/**
 * A function a gateway's client package exports, such as `createUdpClient`, which creates the
 * gateway's client and carries the gateway's id. It also carries `mock`, which loads the gateway's
 * mock, and which only the SDK's test harness calls. Typed by its shape alone, so the SDK holds no
 * gateway's contract.
 */
export interface GatewayFactory extends ClientFactory {
  readonly mock: () => Promise<GatewayMock>;
}

/** The gateways a domain calls, each by the name its handlers use for it. */
export type DomainGateways = Readonly<Record<string, GatewayFactory>>;

export interface DomainConfig<
  Routes extends DomainRoutes = DomainRoutes,
  Gateways extends DomainGateways = DomainGateways,
> {
  readonly name: string;
  readonly description?: string;
  readonly gateways?: Gateways;
  readonly routes: Routes;
}

/** Each gateway's client, as a handler is given it, by the name the configuration gives it. */
export type GatewayClientsOf<Gateways> = {
  readonly [Name in keyof Gateways]: Gateways[Name] extends () => infer Client
    ? Client
    : never;
};

export type ResponsesOf<Route> = Route extends {
  readonly responses: infer Responses;
}
  ? Responses
  : never;

export type StatusCodesOf<Route> = keyof ResponsesOf<Route> & number;

// A required property named for the mistake. The compiler reports it missing, so the message
// reads as the rule that was broken, on the line that broke it.
export type Problem<Message extends string> = {
  readonly [Text in Message]: never;
};

export type IsNever<Type> = [Type] extends [never] ? true : false;

export type IsSame<Left, Right> = [Left] extends [Right]
  ? [Right] extends [Left]
    ? true
    : false
  : false;

export type HasField<Type, Field extends string> = Field extends keyof Type
  ? true
  : false;

// "id" and "linkId" from "/v1/todos/{id}/links/{linkId}".
export type PathParameters<Template extends string> =
  Template extends `${string}{${infer Param}}${infer Rest}`
    ? Param | PathParameters<Rest>
    : never;

// "200, 201" from [200, 201] and ", ".
export type Join<
  Items extends readonly (string | number)[],
  Separator extends string,
> = Items extends readonly [
  infer First extends string | number,
  ...infer Rest extends readonly (string | number)[],
]
  ? Rest extends readonly []
    ? `${First}`
    : `${First}${Separator}${Join<Rest, Separator>}`
  : "";
