---
title: Telemetry
description: The one layout every platform log line follows, the IDs and fields each writer puts at its top, how a line times its work, and how to find a request's or a job's lines by its trace ID.
---

The Frontdoor's functions, the pipeline API, the release workers, the domain SDK, the gateways and
their schedules write their log lines in one layout, so one query on `traceId` finds a request's or
a job's lines, whichever of them wrote it. Each component's page says what its lines hold: this page
says how they are laid out.

## A line

A line is one JSON object. The Frontdoor's functions, the pipeline API, the release workers and
key rotation write it through `logTelemetry`, in `@repo/cloudfront-js-utils`:

```json
{
  "level": "INFO",
  "message": "telemetry",
  "traceId": "1-6756f1a0-5d3a9c0e7b2f41d8a6c4e913",
  "frontdoorRequestId": "4TyzHTaYWb1GX1qTfsHhEqV6HUDd_BzoBZnwfnvQc_1oF26ClkoUSEQ==",
  "lambdaRequestId": "0d7e1c5a-3b8f-4e2a-9c61-f5a2d7b40e18",
  "functionVersion": "12",
  "domain": "todo",
  "telemetry": {
    "event": "origin_request_forwarded",
    "details": { "durationMs": 41, "keysFetchMs": 18, "unsealed": false }
  }
}
```

The [domain SDK's line](/flex-platform/domains/logging/#the-sdks-line), a
[gateway's call line](/flex-platform/gateways/logging/#a-calls-line) and a
[schedule run's lines](/flex-platform/gateways/schedules/#a-runs-lines) follow the same layout, with
Pino's own fields beside it.

- **The top level says which line this is and where it came from:** the IDs, and the platform
  fields, such as `environment`, `domain` and `functionVersion`.
- **`telemetry.details` says how the work went:** `durationMs`, a reason code, and what the work was
  done to.
- **A field is written once per line.** It goes at the top when it describes the line's own writer
  or the work the line is for, and in `details` when it describes what the work was done to. So the
  release worker's `details.functionVersion` is the version a release made live, and the top-level
  `functionVersion` is the worker's own.
- **A line leaves out a field its writer doesn't have,** rather than writing it empty.
- **Count and alarm on `telemetry.event`, never on `level`.** `logTelemetry` writes `"INFO"` or
  `"ERROR"`, and the domain SDK and the gateways write Pino's numeric levels. `telemetry.event` is
  one of a writer's own fixed names, whichever writer it is.

`logTelemetry` takes the top-level fields apart from the details, and names each one it writes, so
nothing in `details` can take a top-level field's place. The CloudFront Function runs it too, so
its argument for them is required: that runtime has no default arguments.

## IDs

Each ID has one name on every line in this layout that holds it. No line holds a bare `requestId`.

| Field | What it is |
|---|---|
| `traceId` | One request or job. For a request, the [CloudFront Function](/flex-platform/frontdoor/cloudfront-function/#logs) makes it, and sends it on as `x-correlation-id`. For a job, see [following a job](#following-a-job) |
| `frontdoorRequestId` | CloudFront's ID for the request |
| `apiRequestId` | API Gateway's ID for the request |
| `lambdaRequestId` | Lambda's ID for the invocation, `awsRequestId` on its context |
| `xrayTraceId` | The X-Ray root |
| `callId` | One gateway call. The [gateway client](/flex-platform/domains/calling-gateways/#a-calls-ids) makes it, and sends it with the call. The domain's line and the gateway's line for the call both hold it |

## Platform fields

| Field | What it is |
|---|---|
| `environment` | The environment the work is for |
| `domain` | The domain the work is for. A gateway logs the domain that called it |
| `gateway` | The gateway's `id`, on a gateway's lines |
| `operation` | The gateway operation a gateway's line is for, once the call names a configured one |
| `functionVersion` | The writing function's own Lambda version, `$LATEST` included. It comes from Lambda's context, or from `AWS_LAMBDA_FUNCTION_VERSION` for the domain SDK and for the lines a gateway writes as it starts. A CloudFront Function writes none |
| `sdkVersion` | The version of the domain SDK, on a domain's lines only |

`invocationFields(context)`, in `@repo/lambda-function`, gives a platform function's
`lambdaRequestId` and `functionVersion` from Lambda's context. Each handler takes the context
Lambda passes it, so no handler reads either from the environment.

## Who writes what

| Writer | At the top | Timing in `details` |
|---|---|---|
| [CloudFront Function](/flex-platform/frontdoor/cloudfront-function/#logs), and the [pipeline API's](/flex-platform/domains/release-pipeline/#the-first-check) | `traceId`, `frontdoorRequestId` | None |
| [Lambda@Edge](/flex-platform/frontdoor/lambda-edge/#logs) | `traceId`, `frontdoorRequestId`, `lambdaRequestId`, `functionVersion`, and `domain` on `origin_request_forwarded` | `durationMs`, `keysFetchMs` |
| [Pipeline API](/flex-platform/domains/release-pipeline/#what-the-api-checks) | `traceId`, `lambdaRequestId`, `functionVersion`, and `environment` and `domain` once the pipeline was allowed | `durationMs`, `keysFetchMs` |
| [Release worker](/flex-platform/domains/release-pipeline/#what-a-release-does), [dead-letter worker](/flex-platform/domains/release-pipeline/#the-dead-letter-worker) | `traceId`, `lambdaRequestId`, `functionVersion`, and `environment` and `domain` once the table holds the release | `durationMs` |
| [Key rotation](/flex-platform/frontdoor/key-rotation/#when-a-run-fails) | `traceId`, `lambdaRequestId`, `functionVersion` | None |
| [JWKS](/flex-platform/frontdoor/sealing-keys/#its-log), [JWKS invalidation](/flex-platform/frontdoor/sealing-keys/#when-the-keys-change) | `traceId`, `lambdaRequestId`, `functionVersion`, and `frontdoorRequestId` on JWKS's | `durationMs` |
| [Domain SDK](/flex-platform/domains/logging/#the-sdks-line) | `traceId`, `frontdoorRequestId`, `apiRequestId`, `lambdaRequestId`, `xrayTraceId`, `environment`, `domain`, `functionVersion`, `sdkVersion`, `route`, and `callId` on a [gateway call's line](/flex-platform/domains/logging/#a-gateway-calls-line) | `durationMs`, and `startMs` on a gateway call's line |
| [Gateway](/flex-platform/gateways/logging/) | `traceId` and `callId` when the domain sent them, `lambdaRequestId`, `functionVersion`, `environment`, `gateway`, `operation`, and `frontdoorRequestId` and `domain` once the caller token is verified | `durationMs`, and `upstreamMs` on a call's line |
| [A gateway's schedule](/flex-platform/gateways/schedules/#a-runs-lines) | `traceId`, `lambdaRequestId`, `functionVersion`, `environment`, `gateway`, `schedule` | `durationMs` |
| CloudFront's access log, for the Frontdoor and the pipeline API | `frontdoorRequestId` as `x-edge-request-id`, and `traceId` as `viewer-request-log-data` | Its own `time-taken` |
| The domain API's [access log](/flex-platform/domains/hosting/#what-a-domain-provides) | `apiRequestId`, `xrayTraceId`, and `environment` and `domain` as fixed text | Its own latency fields |

A gateway logs the `traceId` and `callId` the domain sent with each call, so `traceId` finds every
gateway call a request made, and `callId` pairs each with the domain's line for it.
`apiRequestId` joins a domain's request to its line in the access log, whether or not the API
traces it with X-Ray.

`functionVersion` joins a domain's line to the
[release](/flex-platform/domains/release-pipeline/#what-a-release-does) that deployed it: the
release worker logs that version in its `details`, and the release table holds it.

## Timing

Every time a line holds, `startMs` included, is in whole milliseconds, rounded to the nearest.

`durationMs` is the writer's own time on the work so far, from when its handler started.
Lambda@Edge and the pipeline API write it on every line of a request. Each release worker writes it
on every line of a message, from when the worker took the message.

`keysFetchMs` is the time this request spent fetching the token issuer's keys, when it fetched
them. The JWT verifier, in `@repo/lambda-function`, times each fetch it makes, one that failed
included, and tells only the call that made it. The two functions add up a request's
fetches. A request that used the keys the verifier held has no `keysFetchMs`.

A domain's [gateway call line](/flex-platform/domains/logging/#a-gateway-calls-line) has the call's
own `durationMs`, and `startMs`, when the call started, after the domain received the request.
The [gateway's line](/flex-platform/gateways/logging/#a-calls-line) for the same call has its own
`durationMs`, from when its handler started, and `upstreamMs`, the total time of the upstream calls
it made. The gateway also writes a line for each
[upstream call](/flex-platform/gateways/logging/#an-upstream-calls-line) and each
[load into its caches](/flex-platform/gateways/logging/#a-cache-loads-line), whose `durationMs` is
that call's or that load's alone.

A schedule run's `durationMs` is from when the run started, except on a line for an access to the
secret or a request, which holds that one's own.

A gateway's `durationMs` leaves out the time its function took to start. For a cold call, Lambda's
`REPORT` line for the invocation gives it as `Init Duration`: search the log group for the call's
`lambdaRequestId` as text.

## Following a request

A caller reads the trace ID from `x-correlation-id`, on a refusal from the Frontdoor, on every
answer from the pipeline API, and on a domain's answer. Each component logs to its own log group, in its own account and region, which its page
names. So a request is followed one log group at a time:

```bash
aws logs filter-log-events --region <region> --log-group-name <log group> \
  --filter-pattern '{ $.traceId = "<trace ID>" }' \
  --query 'events[].message' --output text
```

CloudFront's access log isn't in this layout, so search it for the trace ID as text, with
`--filter-pattern '"<trace ID>"'`.

The domain API's access log holds no `traceId`, and nor does a gateway's line for a call whose
client sent none. Take the domain's `apiRequestId` or `frontdoorRequestId` from its line, and filter
on that name instead.

Lambda@Edge's lines from copies that ran outside eu-west-2 are
[dropped](/flex-platform/frontdoor/overview/#logs). The CloudFront Function's line and the access
log cover each of those requests.

## Following a job

A job's lines share one `traceId`, made where the job starts:

| Job | Its trace ID |
|---|---|
| A [release](/flex-platform/domains/release-pipeline/#what-a-release-does) | The trace ID of the pipeline API request that asked for it, so the API's line and every attempt's share it. A message sent without one is traced by its own ID, the same on every attempt |
| A [key rotation](/flex-platform/frontdoor/key-rotation/#when-a-run-fails) run, a [JWKS invalidation](/flex-platform/frontdoor/sealing-keys/#when-the-keys-change), a [JWKS fetch](/flex-platform/frontdoor/sealing-keys/#its-log) | One for each invocation |
| A [schedule run](/flex-platform/gateways/schedules/#a-runs-lines) | One for each run |

A JWKS invalidation's `keyIds` join it to the key rotation run that changed those keys.
