---
title: openapi-rest
description: "The HTTP driver: its package layout and how an operation's input becomes a request."
sidebar:
  label: Overview
---

`@repo/gateway-driver-openapi-rest` is the only package that knows HTTP. Methods, paths, status
codes and headers live here. The runtime and codegen see only an opaque driver definition and an
execution function. The driver describes an upstream in the terms its OpenAPI document uses. It
derives the gateway's schemas from that document.

## Package layout

The package is split by when its code runs.

| Directory | Holds | Runs |
|---|---|---|
| `src/config/` | The driver and authentication definitions, `defineHandler`, and the build-time check of an operation against its schemas. | When codegen loads a configuration. Nothing in it reaches the network or a secret. |
| `src/runtime/` | The executor and everything under it, and `sigV4`'s signing. | When the gateway starts, through the definition's `createExecutor`, which imports it on first call. `sigV4`'s `create` imports its signing the same way. |
| `src/derive/` | Schema derivation from the OpenAPI document, using `@scalar/openapi-parser`. | In `gateway-schemas`, and in codegen, through `deriveSchemasModule`. It reads the document only through `sources.load`. Never bundled. |
| `src/*.ts` | Code both sides use: the client and handler types, the upstream template parser, header rules and path parameter encoding. | Either. |

A lint rule stops `config/` and the shared modules from importing `runtime/`, the AWS SDK or the
runtime package's main entry statically, so codegen loads none of them with a configuration. It also
stops anything except tests from importing `derive/`.

## Input convention

A caller sends one flat `input` object, and does not know which fields become path parameters,
query parameters or headers. The operation declares that for each input field, in the OpenAPI
document's terms. If there is a request body, it goes in the top-level `payload` field.

| Operation field | Purpose |
|---|---|
| `upstream` | `"<METHOD> /path/{param}"`. Methods: GET, POST, PUT, PATCH, DELETE. |
| `parameters` | Maps an input field to `{ in, name? }`. `in` is `path`, `query` or `header`. `name` is the upstream parameter or header, when it differs from the field. Every `{param}` in the template needs an entry with `in: "path"`. |
| `matches` | The document's template that serves this path, when the document does not declare the path itself. Only read when deriving. See [Deriving schemas](/flex-platform/drivers/openapi-rest/deriving-schemas/#paths-the-document-does-not-declare). |
| `narrow` | The shape of a body or outcome that the document leaves open. Only read when deriving. |

```ts
updateUser: {
  upstream: "PATCH /v1/orgs/{orgId}/users/{id}",
  parameters: {
    orgId: { in: "path" },
    userId: { in: "path", name: "id" },
    dryRun: { in: "query" },
    etag: { in: "header", name: "if-match" },
  },
}
// input { orgId: "acme", userId: "u1", dryRun: true, etag: "abc", payload: { name: "Ann" } }
// sends PATCH /v1/orgs/acme/users/u1?dryRun=true with If-Match: abc and body {"name":"Ann"}
```

`parameters` must match the operation's input schema:

- Every schema field appears in `parameters` or is `payload`.
- Every template parameter appears in `parameters` with `in: "path"`.

Two mistakes are caught in three places. The mistakes are a template parameter with no entry, and
a path entry that names a parameter the template lacks. Each one fails:

1. as a type error at `defineGateway`;
2. when the executor is created;
3. during generation.

The type error shows the corrected `parameters` shape. That is either the missing entry, keyed by
the parameter, or an entry whose `name` must be one of the template's.

Codegen also sees the schemas, so it reports more. See
[What is checked, and when](/flex-platform/drivers/openapi-rest/overview/#what-is-checked-and-when).

### How values are sent

The driver builds each request from the mapping. Every input field must be mapped or be
`payload`. An unmapped field is a configuration error, and the request fails as `INTERNAL`. The
diagnostic gives the number of unmapped fields but never their names. This is because a schema
that allows additional properties lets the caller choose the names.

- **Path** values must be scalars. The driver percent-encodes each one as a single segment. It
  rejects a value that is only dots, or that contains `/`, `\`, `?`, `#`, `%` or a control
  character. The URL parser would collapse `..`. An upstream that decodes before it routes would
  reinterpret the rest. For example, `../../admin` would reach `/admin` with the gateway's
  credentials. Constrain path parameter formats in the input schema, so that callers get
  `INVALID_INPUT`. Do not rely on this check.
- **Query** values may be scalars or arrays of scalars. An array repeats the key. The driver
  writes a space as `%20` and a plus as `%2B`, so no upstream reads one as the other.
- **Null and undefined** query and header values are left out.
- **Bodies** are JSON, sent with `Content-Type: application/json`. A `payload` on a GET is an
  error.
- Every request sends `Accept: application/json`.

## What is checked, and when

Codegen checks each operation against its schemas before it emits anything, through the driver's
[`checkSchemas`](/flex-platform/drivers/contract/#checkschemas). The executor checks what it can
without the schemas when it is created, so a gateway that skipped codegen still refuses to start.

| Problem | Codegen | Startup |
|---|---|---|
| `upstream` is not `"<METHOD> /<path>"` with a supported method | Yes | Yes |
| The `upstream` path holds a query, a fragment, whitespace, a backslash, a dot segment or an incomplete `%` escape | Yes | Yes |
| A `{param}` in the path has an invalid name, appears twice, or has an unmatched brace | Yes | Yes |
| A `{param}` has no `parameters` entry with `in: "path"`, or an entry names a parameter the template lacks | Yes | Yes |
| Two fields supply the same path parameter, query parameter or header. Header names are compared without regard to case | Yes | Yes |
| `payload` is mapped as a parameter | Yes | Yes |
| A mapping names a header that is not a valid name, one the driver sets (`content-type`, `content-length`, `host`, `transfer-encoding`, `connection`), one `fetch` never sends as given (`expect`, `keep-alive`, `upgrade`, `sec-fetch-mode`), or one the authentication owns | Yes | Yes |
| The input schema does not describe an object, or its `$ref` resolves to no shared definition, or back to one it is reached from | Yes | |
| A mapped field is not a field of the input schema | Yes | |
| An input field is neither mapped nor `payload`, so nothing would carry it upstream | Yes | |
| A path parameter's input field is not required, which would leave a segment of the path with no value | Yes | |
| The input schema declares `payload` for a method that cannot carry a body | Yes | |
| The driver's `metadata` is malformed, or it and the schemas' `meta` disagree. See [Agreement with the schemas](/flex-platform/drivers/openapi-rest/metadata/#agreement-with-the-schemas) | Yes | |
| A handler is not a function | | Yes |

A misspelled key inside a parameter mapping is a type error at `defineGateway`. An operation with a
custom handler builds its own request, so some of these are left to the handler. See
[What codegen checks for a handler](/flex-platform/drivers/openapi-rest/handlers/#what-codegen-checks-for-a-handler).
What else the executor checks as it starts is in
[Startup](/flex-platform/drivers/openapi-rest/executor/#startup).

## The upstream must use https

The target comes from `FLEX_UPSTREAM_TARGET`, or from the secret field that the driver's `target`
names, which is used instead when both are set. Either way, it must be an absolute https base URL
with no query, fragment or credentials. A path prefix is kept.

`FLEX_UPSTREAM_TARGET` may also be an http URL with a loopback host, which is how a local stub, or
a sidecar that terminates TLS, is reached. An address from the secret, and any absolute URL an
authentication part sends to, must use https whatever its host.
