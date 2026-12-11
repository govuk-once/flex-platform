---
title: Logging
description: The lines a gateway writes for each call, with their telemetry events, and the IDs that join them to the calling domain's lines.
---

A gateway writes JSON lines to standard output with [Pino](https://getpino.io/), under its `id` as
`name`. They go to the function's log group, `/flex/gateway/<environment>/<id>/function`. See
[the Lambda function](/flex-platform/reference/environment/#the-lambda-function).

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

`gateway` and `environment` are on every line the function writes, including those a driver writes
while the function starts. The other fields are on every line of a call from its first step,
including a [driver's own](/flex-platform/drivers/contract/#drivercontext). So a call refused before
its token is verified still holds `traceId` and `callId`.

The gateway keeps `traceId` only when it has a trace ID's form, and `callId` only when it is a
lowercase UUID. It drops either one otherwise, and answers the call as it would without it. A call
from a client that sends neither is found by its `frontdoorRequestId` instead.

## A call's line

The gateway writes one line for each call, as it answers. Besides the fields above, it holds
`telemetry`, with a fixed `event` naming how the call ended, and its `details`:

| Message | Event | Its own details | Level |
|---|---|---|---|
| `response` | `gateway_call_answered` | `outcome`: the outcome's name | `info` |
| The [error's message](/flex-platform/gateways/responses/#what-reaches-a-log) | `gateway_call_refused` | `code`: the [error code](/flex-platform/gateways/responses/#error-codes) | `warn` |
| `Unhandled error in dispatcher` | `gateway_call_failed` | `step`: the [step](/flex-platform/gateways/overview/#a-request) that was running; `frames`: where the error was raised, as file, line and column | `error` |

Every event's `details` hold:

| Detail | What it is |
|---|---|
| `durationMs` | The time from when the handler started |
| `coldStart` | Whether this was the first call since the function started |
| `signal` | The result's [health ruling](/flex-platform/gateways/responses/#health-rulings) |

An answered call's line also holds `input` and `output`, the payload fields the operation's
[allowlists](/flex-platform/gateways/configuration/#logging) select. Any call's line may hold
[`meta`](/flex-platform/gateways/responses/#response-metadata).

Count and alarm on `telemetry.event`, as on every platform line. See
[Telemetry](/flex-platform/reference/telemetry/).

## Following a call

The calling domain's [gateway call line](/flex-platform/domains/logging/#a-gateway-calls-line)
holds the same `callId`, so the two sides of a call pair up, even when a request calls one gateway
more than once. `traceId` finds every gateway call a request made.
