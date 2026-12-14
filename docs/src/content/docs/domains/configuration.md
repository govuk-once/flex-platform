---
title: Domain configuration
description: The fields of a domain's configuration, the rules each is held to, and the problems it reports.
---

A domain declares its name, the gateways it calls and its routes in `src/domain.ts`, with `defineDomain` from the
[domain SDK](/flex-platform/domains/overview/#domain-sdk). The SDK uses this configuration to:

- type each [handler](/flex-platform/domains/handlers/);
- check the configuration as it loads;
- [serve requests](/flex-platform/domains/lambda-handler/) from the domain's function;
- build the domain's [OpenAPI document](/flex-platform/domains/openapi-document/).

The platform reads nothing from it, and sets the
[function's settings](/flex-platform/domains/hosting/#the-domains-function) itself.

## An example

```ts title="src/domain.ts"
import { defineDomain } from "@govuk-once/flex-domain-sdk";
import { createUdpClient } from "@govuk-once/flex-gateway-udp-client";

import { getTodo } from "./routes/get-todo.ts";
import { listTodos } from "./routes/list-todos.ts";
import {
  TodoErrorSchema,
  TodoListSchema,
  TodoParamsSchema,
  TodoQuerySchema,
  TodoSchema,
} from "./schemas.ts";

const domain = defineDomain({
  name: "domain-a",
  gateways: { udp: createUdpClient },
  routes: {
    "GET /v1/todos": {
      handler: listTodos,
      query: TodoQuerySchema,
      responses: { 200: TodoListSchema },
    },
    "GET /v1/todos/{id}": {
      handler: getTodo,
      params: TodoParamsSchema,
      responses: { 200: TodoSchema, 404: TodoErrorSchema },
    },
    // add more routes...
  },
});

export default domain;

declare module "@govuk-once/flex-domain-sdk" {
  interface Register {
    readonly domain: typeof domain;
  }
}
```

The `Register` declaration is what types a handler by its route's key, and its gateways' clients.
[`flex build`](/flex-platform/domains/lambda-handler/#building-the-function) builds the domain's
function from the default export.

The SDK's test fixture, in `domains/sdk/test/fixtures/`, is a complete example of a configuration,
with five routes, their schemas and their handlers.

## The domain

| Field | Rule |
|---|---|
| `name` | 1 to 32 lowercase letters, digits and hyphens, starting with a letter and not ending with a hyphen |
| `description` | Optional. What the domain does, shown in its OpenAPI document. Not blank |
| `gateways` | Optional. Each gateway the domain calls, under the name its handlers use: see [Gateways](#gateways) |
| `routes` | At least one route, keyed by its [route key](#route-keys) |

## Gateways

`gateways` names each gateway the domain calls, as the function its
[client package](/flex-platform/codegen/overview/#the-client-package) exports, such as
`createUdpClient`. A [handler](/flex-platform/domains/handlers/#the-handlers-context) is given each
one's client under the same name, as `gateways.udp`.

The function carries its gateway's id, so the configuration never states it. Each name is the
domain's own choice, and two names can't be given to the same gateway.

The SDK makes each client once, as the function starts, and every request's handler is given the
same one. A client names its gateway's function on its first call, not as it is made. See
[Calling gateways](/flex-platform/domains/calling-gateways/).

A [test](/flex-platform/domains/testing/) replaces each function with its gateway's mock, under the
same name.

## Route keys

A route key names a route's method and path. It has the format `<METHOD> /<version>/<path>`, such
as `GET /v1/todos/{id}`:

- the method is `GET`, `POST`, `PUT`, `PATCH` or `DELETE`;
- the path starts with a version, such as `/v1`, followed by at least one segment;
- a segment is either lowercase letters, digits and hyphens, starting with a letter, or a path
  parameter in camel case, such as `{id}` or `{linkId}`. Each parameter is named once.

Two keys that differ only in a parameter's name, such as `{id}` and `{todoId}`, are the same route.
The SDK refuses them. Two keys that can match one request, such as `GET /v1/todos/{id}` and
`GET /v1/todos/archived`, are accepted. See [Routing](/flex-platform/domains/requests/#routing).

## Routes

| Field | Required | Rule |
|---|---|---|
| `handler` | Yes | Annotated with this route's key: see [Handlers](/flex-platform/domains/handlers/#typing-a-handler) |
| `operationId` | No | The route's name in the OpenAPI document, for a generated client. Camel case, such as `getTodo`, and unique across the domain |
| `description` | No | What the route does, shown in the OpenAPI document. Not blank |
| `params` | When the key has parameters | A Zod object with exactly the key's parameters: see [Path and query fields](#path-and-query-fields) |
| `query` | No | A [strict](#strict-inputs) Zod object: see [Path and query fields](#path-and-query-fields) |
| `body` | No | A [strict](#strict-inputs) Zod schema. Refused on `GET` and `DELETE` |
| `sealed` | No | How to read a [sealed value](#sealed-values), and its schema |
| `responses` | Yes | A Zod schema, or `null` for no body, for each status the route answers with: see [Responses](#responses) |

A route declares no headers, because the Frontdoor forwards only the
[headers it signs](/flex-platform/frontdoor/lambda-edge/#signing). A sealed value is the one header
a route can take, and `sealed` declares it. It has no function settings of its
own either, such as a timeout, because [one function](/flex-platform/domains/hosting/#the-domains-function)
serves every route.

### Path and query fields

A path or query parameter arrives as text. Before the schema validates it, the SDK converts it to
the type its field declares. So each field's type must say how to read it:

| Field | Path | Query |
|---|---|---|
| A string, number or boolean, a string format such as `z.uuid()`, or an enum or literal of one of those types | Yes | Yes |
| An array of one of those | No | Yes |
| Optional, or with a default | No: a path parameter is always in the path | Yes |
| Nullable, an object, a union, a date, or a transform | No | No |

A field may carry refinements, which check a value without changing it.

The SDK reads each value strictly. It converts only text written in the one way its type is
written. Anything else stays text, and the schema refuses it:

| Type | Read | Left as text |
|---|---|---|
| Number | A plain decimal: `-12`, `0`, `2.5`, or `1.50`, which is 1.5 | `+7`, `007`, `1e3`, `0x10`, `.5`, `Infinity`, a negative zero such as `-0` or `-0.0`, and a whole number of 2<sup>53</sup> or more, past the largest safe integer |
| Boolean | `true`, `false` | Any other case or word |
| String | The text as it is | |

A query parameter sent once is one value. A query parameter sent more than once is a list. A field
declared as an array takes either as a list. Any other field takes one value, so it refuses a
parameter sent twice. The strict object refuses a parameter that the schema doesn't declare.

### Strict inputs

Every object in `query` and `body` that names its fields must refuse any other field, at any
depth. Use `z.strictObject` or `.strict()`. This matters because an input can be loosened later,
but never tightened without breaking a caller. An object that names no field stays open, and so
does each side of an intersection. Responses need not be strict.

No input may convert its value before checking it. The SDK refuses `z.coerce`, `z.stringbool()` and
`z.preprocess` in `params`, `query`, `body` and `sealed`, because they accept far more than they appear to.
For example, `z.coerce.number()` reads an empty string as 0. A transform after the check is kept in
`body`.

### Sealed values

A route may take a value that an external system [sealed](/flex-platform/frontdoor/sealing-keys/)
for the domain. The app sends it in `x-flex-sealed` and can't read it. The Frontdoor unseals it,
and the SDK gives the handler what the route's schema outputs, as `unsealed`. `sealed` says how to
read the value:

| `sealed` | The value is read as | Its schema takes |
|---|---|---|
| `{ json: schema }` | JSON, held to the rules a body is | What the JSON holds |
| `{ text: schema }` | UTF-8 text | A string |

A route with `sealed` refuses a request without a sealed value, and a route without it refuses one
with. See [step 7](/flex-platform/domains/requests/#a-request-in-order) of a request.

The external system sets the value's shape, and may add to it without asking. So its objects need
not be strict, as a response's need not. Its schema still may not convert the value before
checking it.

Sealing proves nothing of who sealed the value, or when. So the schema checks the value's shape,
and the handler decides what to trust it for. See
[what sealing doesn't prove](/flex-platform/frontdoor/sealing-keys/#what-sealing-doesnt-prove).

### Responses

A route declares every status it answers with, a failure of its own as well as a success:

```ts
responses: { 200: TodoSchema, 404: TodoErrorSchema }
```

| Status | Takes |
|---|---|
| 200, 201, 202 | A schema, or `null` for no body |
| 204 | `null` only |
| 400, 404, 409, 410, 422, 429 | A schema of the domain's own, or `null`. The SDK gives a failure's body no shape |

A route may declare any status that a handler decides from the request it is given. The SDK
refuses every other status:

- 401 and 403, because the app reads either as an
  [expired token](/flex-platform/frontdoor/cloudfront-function/#rejections) and sends the request
  again;
- those about the request's method, length or media type, such as 405, 413 and 415, because the
  SDK or another part of the platform answers them, so a route's own would read as the platform's;
- those that need a header the Frontdoor doesn't forward or a handler can't set, such as 206 and
  412, and WebDAV's;
- a 5xx status: [any handler](/flex-platform/domains/handlers/#what-a-handler-returns) may return a
  500, 502, 503 or 504, and no route declares one.

## Errors

The compiler reports most broken rules on the field that broke them. `defineDomain` checks the
rest as `src/domain.ts` is imported:

- the domain's name;
- strict and unconverted inputs;
- path and query fields that can't be read from text;
- two keys for one route;
- an `operationId` that isn't camel case, or is used twice;
- a blank `description`;
- a gateway that isn't a client package's function, or two names for one gateway.

It also checks what the types hold, in case a configuration bypassed them. It throws an error
that lists every problem, each written as `<field>: <problem>, <fix>`:

```text
The domain's configuration is not valid:
  - function: unknown field, must be one of: name, description, gateways, routes
  - name: invalid format, must be 1 to 32 lowercase letters, digits and hyphens, starting with a letter and not ending with a hyphen
  - routes["GET /v1/todos"].body: not allowed, a GET route takes no body
  - routes: duplicate routes, parameter names do not tell apart: "GET /v1/todos/{id}", "GET /v1/todos/{todoId}"
```

Anything that imports `src/domain.ts` fails on the same problems: a domain's tests, its CI and its
function as it loads.
