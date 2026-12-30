---
title: Calling gateways
description: How a domain calls a gateway through its typed client, what each call carries, how the client reports each call, and what it throws when the gateway doesn't answer.
---

A domain calls a gateway through the gateway client, `@govuk-once/flex-gateway-client`. The
client invokes the gateway's Lambda function directly through the Lambda API, not over HTTP.

Codegen builds each gateway a [client package](/flex-platform/codegen/overview/#the-client-package).
It holds the gateway's [call contract](/flex-platform/codegen/call-contract/) and one function,
named for the gateway, that creates a client typed by that contract. A domain installs:

- the gateway client;
- the client package of each gateway it calls.

pnpm installs `@aws-sdk/client-lambda`, the gateway client's one peer dependency, with it.

A domain [declares](/flex-platform/domains/configuration/#gateways) each gateway it calls by the
function its package exports. The SDK makes the client, and gives it to each handler. A
[call route](/flex-platform/domains/configuration/#call-routes) calls the same client, with no
handler:

```ts
import { createUdpClient } from "@govuk-once/flex-gateway-udp-client";

defineDomain({
  name: "linked-services",
  gateways: { udp: createUdpClient },
  routes: { ... },
});

// In a handler:
const response = await gateways.udp.getIdentityExchange({ requiredService });
```

The function carries the gateway's id, as `createUdpClient.gatewayId`.

The client takes no settings, so a domain is never given a function name or an ARN. The client
invokes the function `gateway-<environment>-<id>` through its one alias, `live`, in the domain's
own account and region. Gateways and domains share an account, and each gateway's stack deploys its
function under this name.

The name follows the
[template every resource name follows](/flex-platform/infrastructure/overview/#rules-for-stacks-and-constructs).
So a domain's permissions can name its own environment's gateways and no other's.

The client takes the environment from the `FLEX_ENVIRONMENT` variable. A
[release](/flex-platform/domains/releasing/) sets it on every domain's
function. The client reads the variable on its first call, not when it is created. So a module can
create its client as it is imported, and a call fails if the variable is not set. A domain's
function [refuses to start](/flex-platform/domains/lambda-handler/#as-the-function-loads) without
it, so there the call never fails for that reason. The Lambda client
takes the region and credentials from the function it runs in.

To test a domain that calls a gateway, use the SDK's [test harness](/flex-platform/domains/testing/),
which gives each handler the gateway's mock in place of its client, or, against the deployed
domain, the deployed gateway, as the test chooses. To test the
client itself against a stand-in for Lambda's API, set `FLEX_ENVIRONMENT`, and point the client at
the stand-in with the AWS SDK's own `AWS_ENDPOINT_URL_LAMBDA` variable.

The client has one function for each of the gateway's operations, and nothing else. Each function
is named for its operation and takes the operation's input. Where the input can be an empty object,
such as one whose every field the gateway [sets](/flex-platform/gateways/configuration/#secure-bindings),
the call can leave it out, and the client sends `{}`. An editor shows each function with the
description the configuration gives its operation. A call sends one
[envelope](/flex-platform/gateways/overview/#a-request) and returns the gateway's response. The
response is typed by the operation: it is either an error envelope or one of the operation's
outcomes.

The client sends each call only once, with the AWS SDK's retries turned off (`maxAttempts: 1`). This is
because a retried invoke could repeat an upstream write, and deciding whether to retry needs to know
the operation and the deadline. The client leaves the invoke's `LogType` unset, so it never asks for
the end of the gateway's execution log.

A call's second argument, its options, can carry a `signal` that stops the client waiting. A call
that leaves its input out and passes options gives `undefined` for the input. A call that
carries none still stops at the caller's deadline.

## The caller context

The caller context holds what a call sends on its caller's behalf. The call itself does not carry
it. The context is set once for a request, by running its handler inside `withCallerContext` from
`@govuk-once/flex-gateway-client/caller`. Every call made from the handler then carries it, however
many `await`s deep.

The [domain SDK](/flex-platform/domains/requests/#a-request-in-order) does this for every handler it
calls, and for each call route's call, so a domain developer does not need to. This entry point is kept apart from the client's main
one so that an editor does not offer it. Nothing exports a way to read the context back.

```ts
import { withCallerContext } from "@govuk-once/flex-gateway-client/caller";

withCallerContext(
  { deadline, secure: { token }, mockGateways, traceId, onCallSettled },
  () => handler(context),
);
```

- `deadline` is when the caller stops waiting, in epoch milliseconds. At that time the client
  abandons any call still waiting, and it does not send a call made after it. The caller keeps its
  own margin for answering after a call. The SDK passes the request's
  [deadline](/flex-platform/domains/lambda-handler/#the-deadline), which holds its margin back
  already. The deadline is not yet sent to the gateway. The gateway works out its own deadline from
  its invocation.
- `secure` is `{ token }`. The token is the [caller token](/flex-platform/frontdoor/caller-token/)
  from the request's `x-flex-secure` header, passed on unchanged. The gateway verifies it, and
  sets an operation's [bound fields](/flex-platform/gateways/configuration/#secure-bindings)
  from its claims, so the input leaves them out. If `secure` is missing, the client sends no token. The gateway then refuses
  every call with `UNAUTHENTICATED`, even for an operation with no bindings.
- `mockGateways` is the ids of the gateways whose mocks the caller chose, from the caller token's
  `mockGateways`. A call to one of them invokes its
  [mock](/flex-platform/reference/environment/#the-mock), `gateway-<environment>-<id>-mock`,
  through its `live` alias, in place of the gateway. Only a
  [test user's token](/flex-platform/frontdoor/lambda-edge/#choosing-mock-gateways) names any.
- `traceId` is the request's [trace ID](/flex-platform/reference/telemetry/#ids), which the client
  sends with each call. See [A call's IDs](#a-calls-ids).
- `onCallSettled` is called once for each call that settles. See
  [When a call settles](#when-a-call-settles). The SDK passes one that
  [logs the call](/flex-platform/domains/logging/#a-gateway-calls-line).

If a call is made outside a caller context, the client refuses it before sending anything. It
throws an `Error`, not a `GatewayInvocationError`, because the mistake is in the caller's code. A
domain's module scope and its [schemas](/flex-platform/domains/requests/#schemas) run outside one.

## A call's IDs

Each call sends two IDs to the gateway in the invoke's `ClientContext`, not in the envelope:

```json
{ "custom": { "traceId": "1-67a1b2c3-0123456789abcdef01234567", "callId": "…" } }
```

- `traceId` is the caller context's, sent only when it has a trace ID's form.
- `callId` is a UUID the client makes for each call, so two calls to one gateway in one request are
  told apart.

The gateway logs both on its [lines for the call](/flex-platform/gateways/logging/).

## When a call settles

Once a call has an answer or has failed, the client calls the caller context's `onCallSettled`
with:

| Field | What it is |
|---|---|
| `gateway`, `operation` | The gateway's id and the operation's name |
| `callId` | The call's [ID](#a-calls-ids) |
| `startedAt` | When the call started, in epoch milliseconds |
| `durationMs` | How long the call took |
| `result` | One of `{ outcome }`, the outcome's name, for a success; `{ code }`, the error code, for an error envelope; or `{ reason }`, the [reason](#when-the-gateway-does-not-answer), for a call the gateway didn't answer |

A call that throws before it is sent, because it was made outside a caller context or its input
can't be serialised to JSON, isn't passed on. If `onCallSettled` throws or rejects, the call's
result is unchanged.

## When the gateway does not answer

If the gateway does not answer, the client throws a `GatewayInvocationError` instead of returning
a response. Its `reason` is one of:

| Reason | When |
|---|---|
| `invoke_failed` | Lambda did not take the call: it was throttled, not permitted, or named no function, or Lambda was unreachable. |
| `function_error` | The function failed instead of answering, as it does when it times out or fails to start. |
| `invalid_response` | The answer is not a response envelope, or its `data` holds a field named `__proto__`. |
| `aborted` | The call's `signal` stopped the wait. The call may still have completed, and it is not sent again. |
| `timed_out` | The caller's deadline passed, before the gateway answered or before the call was sent. One that was sent may still have completed, and it is not sent again. |

If a handler doesn't catch the error, or a call route's call fails this way, the domain SDK
answers by its `reason`. See
[When a gateway call fails](/flex-platform/domains/handlers/#when-a-gateway-call-fails).

The error's message is fixed text, so it is safe to log. For `invoke_failed` it adds the AWS SDK
error's name, and for `function_error` it adds Lambda's `FunctionError` value. It never includes
the service's message or the function's error payload, because either can hold request data.

The error also names the call it was thrown for, as `gateway`, the gateway's id, and `operation`,
the operation's name. Both are configuration, so they are safe to log too. Each is `undefined` on
an error created without the call, such as one a test creates with only a reason and a message.

## What the client checks

The client checks the response envelope's shape. It:

- reads only the fields an envelope has, and only those the answer holds itself, never inherited
  ones;
- refuses an error code the platform does not define;
- leaves out a `meta` value that is not a scalar, because every part of `meta` is optional to a
  caller.

The client does not check the outcome's data, or that the outcome is one the operation declares.
The gateway does that against its schemas before it answers. A gateway's contract only changes
[compatibly](/flex-platform/gateways/compatibility/), so a domain compiled against an earlier
version still understands every answer. An upstream may add a field, or a value to a list of known
ones, and the gateway
[lets it through](/flex-platform/drivers/openapi-rest/deriving-schemas/#inputs-and-outcomes-are-converted-differently).
If an answer no longer has the shape the outcome declares, the gateway refuses it as
`UPSTREAM_CONTRACT_VIOLATION`.
