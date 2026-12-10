---
title: Fixtures and the mock
description: What a gateway's mock is, the fixtures it answers from, and how to write them.
---

Every gateway has a mock beside it. The mock is the gateway's own runtime with a different
executor. Instead of calling the upstream, it answers each call from the gateway's fixtures. A
caller meets the same envelope, the same validation and the same codes from the mock as from the
gateway, but never a timeout, a rate limit or an upstream that is down, unless a fixture says so.

Codegen builds the mock's bundle in `.gen/mock/`. Where an environment has test users, the
gateway's stack deploys it as
[`gateway-<environment>-<id>-mock`](/flex-platform/reference/environment/#the-mock). A test user
[chooses](/flex-platform/frontdoor/lambda-edge/#choosing-mock-gateways) which gateways' mocks answer
each request.

## What the mock runs

The mock runs every step of [a request](/flex-platform/gateways/overview/#a-request) that the
gateway runs. Only the execution step is different:

- It verifies the caller token, so a call without one is `UNAUTHENTICATED`. It answers only a
  caller whose token chooses this gateway's mock, and any other is `UNAUTHENTICATED` too.
- It routes on the operation and validates the input, so a bad request is `OPERATION_NOT_FOUND` or
  `INVALID_INPUT`.
- It sets the fields of the [secure bindings](/flex-platform/gateways/configuration/#secure-bindings)
  from the caller token, so an input that already carries one is `INVALID_INPUT`.
- In place of the driver, `createMockExecutor` from `@repo/gateway-mock` answers from the
  operation's fixture. It reads no secret and calls no upstream.
- The runtime validates the answer against the outcome's schema, and validates any `meta`, as it
  does a driver's.
- It writes the gateway's [log lines](/flex-platform/gateways/logging/), with the same fields, so it
  reads `FLEX_ENVIRONMENT` as the gateway does.

### It keeps nothing

The input is validated, checked against the bindings and matched against the
[cases](#matching-a-case), but it never changes an answer. An update answers with its fixture,
whatever it was sent, and a read after it answers with its own fixture, not with what the update
wrote. So a test against the mock checks the shape of each answer and the codes it can meet, not
that a write is read back.

The mock never imports `gateway.config.ts`. That would bring the driver and any custom handlers
into its bundle, and the mock runs neither. Codegen writes what the runtime reads from the
configuration into `.gen/mock/config.js` instead: the gateway's id, its `policy`, and each
operation's `secure` bindings and `log` selections. It writes them again on every run, so they
always match the configuration.

## Fixtures

A gateway's fixtures are in `fixtures/`, beside `schemas/`. Each operation has its own file, named
for it, such as `fixtures/getIdentity.json`:

```json title="fixtures/getIdentityExchange.json"
{
  "default": {
    "outcome": "ok",
    "data": { "serviceId": "mock-dvla-0001", "serviceName": "dvla" }
  },
  "cases": [
    {
      "when": { "requiredService": "mock-not-linked" },
      "error": "NOT_FOUND"
    }
  ]
}
```

- `default` is the answer when no case matches. Every fixture has one.
- `cases` is optional. The mock tries the cases in order and answers with the first that matches.
- An answer is either an `outcome` with its `data`, or an `error`. Write `data` out even for an
  outcome that holds nothing, such as `"data": null`, so the file says what the mock answers.
- `error` is a code the execution step raises: `NOT_FOUND`, `RATE_LIMITED`,
  `UPSTREAM_CONTRACT_VIOLATION`, `UPSTREAM_ERROR`, `UPSTREAM_REJECTED`, `UPSTREAM_TIMEOUT` or
  `UPSTREAM_UNAVAILABLE`. The steps before it produce their own codes, from the request.
- `data` may answer with the caller's own values. See
  [Answering as the caller](#answering-as-the-caller).
- An answer may give `meta`, by the names the gateway's schemas declare. The mock reports each one
  as a driver would, so the runtime's
  [rules for `meta`](/flex-platform/gateways/responses/#response-metadata) apply.

### Matching a case

`when` is a partial input. The mock reads each object in it field by field, so a case names only
the fields it cares about. Any other value, an array included, has to equal the input's value at
the same place. `null` matches only a field that holds `null`, never a missing one.

A field bound to the caller token, such as UDP's `requestingServiceUserId`, always holds the
caller's own value. So a case that matches on one is reached only by a caller whose token holds
that value. Match on a field the caller chooses where you can.

### Answering as the caller

The mock is called by test users, each with their own caller token. Where the upstream answers
with the caller's own identifiers, a fixed value would be someone else's. So anywhere in an
outcome's `data`, an object whose only key is `$caller` stands for that claim of the caller token:

```json title="fixtures/getNotificationPreferences.json"
{
  "default": {
    "outcome": "ok",
    "data": {
      "data": { "consentStatus": "accepted", "pushId": { "$caller": "pushId" } }
    }
  }
}
```

It names `pairwiseId`, `service` or `pushId`. Every test user is answered with their own push ID,
and one fixture serves them all, so many domains can test against the same fixtures.

## Writing fixtures

`pnpm fixtures` writes a fixture for each operation that has none, from the latest schema version:

```bash
pnpm --filter @repo/gateway-service-example fixtures                        # every operation without one
pnpm --filter @repo/gateway-service-example fixtures --operation getTopics  # this one's default, again
```

- It generates `default` from the operation's first outcome, with
  [json-schema-faker](https://github.com/json-schema-faker/json-schema-faker). The data holds every
  field the schema declares, optional ones included, so you delete what you don't want rather than
  find what is missing.
- It never writes over a fixture unless you name its operation with `--operation`. That replaces
  the fixture's `default` and keeps its `cases`.
- The same schemas always generate the same data, so a run on unchanged schemas changes no file.
- It fails if data it wrote doesn't pass its outcome's schema, which can happen with a schema such
  as one with overlapping `oneOf` branches. It writes the data anyway, for you to fix.

The generated data has the right shape, but its values are random strings and numbers. Edit them
into what the upstream would answer, and add the cases callers need. It needs no network, and
never runs during generation.

Fixtures are public, because this repository is. They hold synthetic data only: never a real
person's details, and never a credential. A value that stands in for a token or a key uses the
`SYNTHETIC_` form that [secret scanning](/flex-platform/start/working-in-the-repo/#checks-on-a-pull-request)
lets through, such as `SYNTHETIC_ACCESS_TOKEN`.

## What codegen checks

Codegen checks the fixtures against the latest schemas after its
[other checks](/flex-platform/codegen/checks/), and writes nothing unless every one holds up:

- Every operation has a fixture, and every file in `fixtures/` is an operation's.
- Every fixture is one the format above allows, with a `default`.
- Every `outcome` is one the operation declares, and its `data` passes that outcome's validator. So
  the mock never answers with what the gateway would refuse. Data that refers to the caller is
  checked with a string in place of each reference, so a reference goes only where the schema
  takes a string.
- Every `$caller` names a claim, in an object that holds nothing else.
- Every `error` is one of the codes above.
- Every `meta` name is one the gateway declares, and its value passes its validator.
- Every field `when` names is one the input declares, so no case is one that no input can reach.

The outcome schemas are loose. Deriving
[opens their objects and drops their bounds](/flex-platform/drivers/openapi-rest/deriving-schemas/#inputs-and-outcomes-are-converted-differently),
so these checks catch the wrong shape, not an unrealistic value.

The fixtures follow the latest schema version. A new version that adds a field passes with the
fixtures as they are, because outcomes are open. Add the field to the fixtures that should show it.
