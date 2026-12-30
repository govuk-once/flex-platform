---
title: Logging
description: The lines a gateway writes for each call, each upstream call, each reported value it leaves out and each load into its caches, with their telemetry events, and the IDs that join them to the calling domain's lines.
---

A gateway writes JSON lines to standard output with [Pino](https://getpino.io/), under its `id` as
`name`. They go to the function's log group, `/flex/gateway/<environment>/<id>/function`. See
[the Lambda function](/flex-platform/reference/environment/#the-lambda-function). A schedule's
runs log to a group of their own: see
[a run's lines](/flex-platform/gateways/schedules/#a-runs-lines).

## Every line

Besides Pino's own fields, a line holds:

| Field | What it is |
|---|---|
| `gateway` | The gateway's `id` |
| `environment` | The environment the function runs in, from `FLEX_ENVIRONMENT` |
| `traceId` | The request's trace ID, if the calling domain [sent one](/flex-platform/domains/calling-gateways/#a-calls-ids) |
| `callId` | The call's ID, if the calling domain sent one |
| `lambdaRequestId` | The invocation's request ID |
| `functionVersion` | The function's version |
| `frontdoorRequestId` | CloudFront's ID for the request, the caller token's `jti`, once the token is [verified](/flex-platform/frontdoor/caller-token/#verifying) |
| `domain` | The calling domain, from the caller token's `domain` claim, once the token is verified |
| `operation` | The operation, once the call names a configured one |

`gateway`, `environment` and `functionVersion` are on every line the function writes, including
those written while the function starts. The other fields are on every line of a call from its
first step, including a [driver's own](/flex-platform/drivers/contract/#drivercontext). So a call
refused before its token is verified still holds `traceId` and `callId`.

The gateway keeps `traceId` only when it has a trace ID's form, and `callId` only when it is a
lowercase UUID. It drops either one otherwise, and answers the call as it would without it. A call
from a client that sends neither is found by its `frontdoorRequestId` instead.

## A call's line

The gateway writes one line for each call, as it answers. Besides the fields above, it holds
`telemetry`, with a fixed `event` naming how the call ended, and its `details`:

| Message | Event | Its own details | Level |
|---|---|---|---|
| `response` | `gateway_call_answered` | `outcome`: the outcome's name | `info` |
| The [error's message](/flex-platform/gateways/responses/#what-reaches-a-log) | `gateway_call_refused` | `code`: the [error code](/flex-platform/gateways/responses/#error-codes) | `warn`, or `error` for `INTERNAL` |
| `Unhandled error in dispatcher` | `gateway_call_failed` | `step`: the [step](/flex-platform/gateways/overview/#a-request) that was running; `frames`: where the error was raised, as file, line and column | `error` |

Every event's `details` hold:

| Detail | What it is |
|---|---|
| `durationMs` | The time from when the handler started |
| `coldStart` | Whether this was the first call since the function started |
| `signal` | The result's [health ruling](/flex-platform/gateways/responses/#health-rulings) |
| `upstreamMs` | The total of the call's [upstream calls'](#an-upstream-calls-line) `durationMs` |
| `upstreamCallCount` | How many upstream calls the call made |

A driver may make several upstream calls at once, so `upstreamMs` can be more than the call's
`durationMs`.

An answered call's line also holds `input` and `output`, the payload fields the operation's
[allowlists](/flex-platform/gateways/configuration/#logging) select. Any call's line may hold
[`meta`](/flex-platform/gateways/responses/#response-metadata).

Count and alarm on `telemetry.event`, as on every platform line. See
[Telemetry](/flex-platform/reference/telemetry/). To tell a fault of the gateway's own from a call
it was right to refuse, read `signal`: it is `unhandled` for every such fault, whether the event is
`gateway_call_failed` or a `gateway_call_refused` whose `code` is `INTERNAL`. Lambda's `Errors`
metric counts neither, because the gateway still answers the call.

## An upstream call's line

The gateway writes a `gateway_upstream_called` line for each call a driver makes to the upstream
through [`ctx.upstream`](/flex-platform/drivers/contract/#drivercontext). It holds the fields of
the gateway call's lines, and these `details`:

| Detail | What it is |
|---|---|
| `durationMs` | The upstream call's own time, or for one that timed out, the time it waited |
| `replayed` | Whether the request was sent once more, after the upstream [refused the gateway's credentials](/flex-platform/drivers/openapi-rest/authentication/#when-the-upstream-refuses-a-credential) |
| `credentialsRefused` | Whether the upstream refused the gateway's credentials, whether or not the request was sent again |
| `outcome` | The outcome the answer maps to, one the operation declares |
| `code` | The error code the answer maps to, or for a call that failed, its error's: `UPSTREAM_TIMEOUT` for one that timed out, and `INTERNAL` for an error that declares no error code |

A line with a `code` is logged at `warn`. No line holds a method, a path, a status, a header or a
payload field.

## A reported value left out

The gateway writes a `gateway_meta_left_out` line at `warn`, with the message `Reported metadata
left out`, for each value a driver reported that the call's
[`meta`](/flex-platform/gateways/responses/#response-metadata) leaves out. It holds the fields of
the gateway call's lines, and these `details`:

| Detail | What it is |
|---|---|
| `name` | The name the driver reported it under |
| `reason` | Why it was left out: the schema locations that refused it, or fixed text such as `the gateway does not declare it` |

It never holds the value.

## A cache load's line

The gateway writes a `gateway_cache_loaded` line each time it loads its secret, the caller token's
keys or a [`sigV4`](/flex-platform/drivers/openapi-rest/authentication/#sigv4) role's credentials,
and none when its cache serves them. It holds the fields of the call that needed the load, if any,
and these `details`:

| Detail | What it is |
|---|---|
| `cache` | `secret`, `caller_token_keys` or `role_credentials` |
| `refresh` | `false` for the cache's first load since the function started, `true` after |
| `durationMs` | The load's own time |
| `reason` | For a load that failed, logged at `warn`: the error's name, such as `AccessDeniedException`, or `unnamed_error`. For the keys, it may be one of the gateway's [own reasons](/flex-platform/frontdoor/caller-token/#verifying) |

## Following a call

The calling domain's [gateway call line](/flex-platform/domains/logging/#a-gateway-calls-line)
holds the same `callId`, so the two sides of a call pair up, even when a request calls one gateway
more than once. `traceId` finds every gateway call a request made.
