---
title: Code generation
description: What gateway-codegen reads, what it writes, and in what order.
sidebar:
  label: Overview
---

`gateway-codegen` runs in a gateway package. It loads `gateway.config.ts`, the latest version in
`schemas/` and the [fixtures](/flex-platform/gateways/fixtures/) in `fixtures/`, and writes
everything it generates to `.gen/`:

```bash
pnpm --filter @repo/gateway-service-udp codegen   # one gateway
pnpm codegen                                         # every gateway with a codegen script
```

There is no build step. The CLI runs from source. `bin/gateway-codegen.js` registers tsx and
imports `src/cli.ts`. So the CLI and the configurations it loads can use all of TypeScript, not
only the subset that Node can strip on its own.

## Output

The output is split into directories because they are deployed separately. `runtime/` is what
the gateway runs. `schedules/` is what each of its schedules runs. `mock/` is what
[its mock](/flex-platform/gateways/fixtures/) runs. `client/` is what a service that calls the
gateway imports.

| Path | Contents |
|---|---|
| `.gen/runtime/entry.js` | The handler. It combines the configuration, the validators and the executor the driver builds. It reads the environment and exports `handler`. See [The entry point](/flex-platform/codegen/entry-point/). |
| `.gen/runtime/validators/` | Standalone Ajv validators: one for each operation's input, each declared outcome and each `meta` name. `schemas.js` holds them, as self-contained JavaScript with no package imports. `index.js` maps each operation, and each `meta` name, to its validators. |
| `.gen/runtime/bundle.mjs` | `entry.js` and everything it imports, bundled by esbuild as ESM for Node 26. Only Node's builtins are left for the platform to resolve. This is the deployed artifact, and its handler is `bundle.handler`. |
| `.gen/schedules/manifest.json` | Every schedule, by name, with every default applied. Written for every gateway, with an empty list for one with none. See [A schedule's entry point](/flex-platform/codegen/entry-point/#a-schedules-entry-point). |
| `.gen/schedules/<name>/entry.js` | A schedule's handler. It imports the schedule's script and nothing of the configuration. |
| `.gen/schedules/<name>/bundle.mjs` | The schedule's `entry.js` and everything it imports, bundled as the gateway's is. Its handler is `bundle.handler`. |
| `.gen/mock/config.js` | What the runtime reads from the configuration: the id, `policy`, and each operation's `secure` bindings and `log` selections. The mock never imports the configuration itself. |
| `.gen/mock/fixtures.js` | The fixtures, as codegen checked them. |
| `.gen/mock/entry.js` | The mock's handler. It combines those with the runtime's validators and the mock executor, and exports `handler`. |
| `.gen/mock/bundle.mjs` | `entry.js` and everything it imports, bundled as `runtime/bundle.mjs` is. It holds no driver and no custom handler. |
| `.gen/client/rpc.ts` | The call contract as types: each operation's input and the union of its outcomes. See [The call contract](/flex-platform/codegen/call-contract/). |
| `.gen/client/index.ts` | The contract, the names of the answers the fixtures hold, as `NamedAnswers`, and a function named for the gateway, such as `createUdpClient`, that creates a [gateway client](/flex-platform/domains/calling-gateways/) typed by it and loads the mock as `mock`. Codegen builds the client package from it. |
| `.gen/client/mock.ts` | A function named for the gateway, such as `createMockUdpClient`, that creates a client answered in process by the gateway's mock. Codegen builds the client package's mock from it. |
| `.gen/client/package/` | The [client package](#the-client-package) a domain installs: `package.json`, `index.js`, `index.d.ts`, `mock.js`, `mock.d.ts`, and `answers.d.ts`, which both declarations share. |

No package includes `.gen/` in its TypeScript project, so nothing typechecks any of it where it
is written. Nothing outside `.gen/` imports `runtime/` or `schedules/`. The generated entry point,
also in `.gen/`, reads the validators.

`client/` is different. A domain installs its package, and typechecks against it with its own
sources. Codegen tests compile a generated contract, and typecheck a domain against the fixture
gateway's package. So the generated output is checked in at least one place.

## Order of a run

Codegen checks a gateway in stages before it writes anything, and stops at the first stage that
finds a problem. The stages, in order, are in [What codegen checks](/flex-platform/codegen/checks/).
Only once every stage has passed does codegen delete `.gen/` and write it again, with the
validators, entry point, bundle, schedules, mock, contract and client package. So a gateway the checks reject keeps
its existing output.

## Guarantees and limits

- **Each run reads from disk.** It reads `gateway.config.ts` and the latest version in `schemas/`
  from the files on disk, not from anything a process loaded earlier. This matters because the
  entry point imports the configuration, and esbuild reads it again when it bundles.
- **One gateway is generated per process.** Node reuses a module it has already evaluated, and
  codegen cannot remove one from its cache. On a second run in the same process, whatever the
  configuration imports would be out of date. So the command does one run.
- **One run at a time for each generated directory.** Nothing coordinates two runs, and one
  command generates a gateway.
- **The bundle is built during generation, not at deployment.** A gateway that cannot be bundled
  fails at a point where the cause is easy to find. The same gateway always bundles to the same
  bytes.

## The client package

`.gen/client/package/` is the gateway's client as a package a domain installs. It is named
`@govuk-once/flex-gateway-<id>-client`. It exports the contract's types and one function, named
for the gateway, such as `createUdpClient` for `udp`. So a domain that imports several gateways'
packages has no two exports of the same name.

The function carries, as `mock`, a function that loads the gateway's mock, for a domain's
tests. The mock is a function named the same way, such as `createMockUdpClient`. It creates a
client of the same type, which the gateway's mock answers in the domain's own process, and carries,
as `answers`, every answer a test may
[choose](/flex-platform/gateways/fixtures/#choosing-an-answer) for each operation. The package
exports only its index, so a domain reaches the mock through the function alone. See
[in a domain's tests](/flex-platform/gateways/fixtures/#in-a-domains-tests).

The function takes nothing. It creates a
[gateway client](/flex-platform/domains/calling-gateways/) for the gateway's function. The
gateway client names that function from the id and the domain's environment. The client has a
function for each operation the latest schema version holds. The package lists their names,
because the contract's types are gone at runtime.

Codegen [refuses](/flex-platform/codegen/checks/#generic-checks) an id that can't name the
package or the function, and a name no operation may have, such as `then`, before it writes
anything.

rolldown builds the package in one pass from `client/index.ts` and `client/mock.ts`, so its
modules and declarations agree on what is external:

- It leaves the gateway client, `@govuk-once/flex-gateway-client`, external. The package names it
  as its one peer dependency. So a domain calling several gateways has one copy of the client, and
  one `GatewayInvocationError`.
- It bundles in the shared types the contract names from `@repo/gateway-core`, which is not
  published.
- It bundles the [in-process mock](/flex-platform/gateways/fixtures/#in-a-domains-tests) into
  `mock.js` alone, which `index.js` loads only when `mock` is called. The import's specifier is held
  in a constant rather than written into it, so no bundler follows it. A domain's function holds
  none of the mock, and never loads it. The specifier is relative to `index.js`, never built from
  `import.meta`, because a domain's function is bundled as CommonJS, which leaves `import.meta`
  empty.

Codegen resolves each of these from its own dependencies, so a gateway declares none of them.
`mock.d.ts` takes the contract and `NamedAnswers` from the package's own name, so each is declared
once, in `index.d.ts`. A codegen test bundles a domain that imports the fixture gateway's package,
as a domain's function is bundled, and checks that it loads and holds none of the mock.

The declarations are written from each module on its own, as TypeScript's
`isolatedDeclarations` does. This is because the compiler emits none for a file it reaches through
`node_modules`, and that is how the workspace links its packages. So every export of
`@repo/gateway-core` states its type. If a module does not, generation fails, naming the file and
the line.

The package's version has three parts:

1. the gateway client's major
2. the number of the gateway's latest schema version
3. `0`

So it is `0.1.0` for a gateway at `0001.json` and client `0.1.0`, and `0.10.0` at `0010.json`.
Writing a schema version raises it with nothing else to change. A client at `1.x` takes every
gateway's package to `1.<n>.0` on its next generation.

The package's peer range is the client it was generated with, and every later release of that
major, such as `>=0.1.0 <1.0.0`. The range is spelled out because under `1.0.0` a caret admits only
the same minor. This is the version codegen writes. A release keeps its major and minor and sets
the patch. See [Releasing packages](/flex-platform/start/releasing/).

## Validators

Validators are Ajv standalone code, generated from the latest schemas. They are self-contained
JavaScript. Codegen bundles Ajv's runtime helpers and formats into them at generation time,
resolving them from its own dependencies. This means:

- the validators run without codegen or Ajv installed;
- no one keeps a manual list of helpers;
- the validators have no package imports and no declaration files.

The validators read only the fields an object holds, never fields it inherits. Every value a
validator sees was parsed from JSON, so it inherits from `Object.prototype`. Without this rule, the
prototype would answer a schema naming `constructor` or `toString`. An empty object would then
satisfy a requirement for such a field.

Codegen builds its Ajv with `schemaAjv`, from `@repo/gateway-schema`. A driver's deriving asks what
an upstream's schema makes of a value with `checkValue`, from the same package, which builds its
Ajv the same way. So both read a schema with one dialect, the same formats and an object's own
fields. Neither applies `unevaluatedProperties` or `unevaluatedItems`, which
[a version may not hold](/flex-platform/gateways/schemas/#a-version-is-data), so the validators
hold none of the code Ajv writes to track what each schema matched. A test holds codegen's `ajv` and
`ajv-formats` to the versions that package uses.
