---
title: Responses and errors
description: The response envelope, response metadata, error codes and their health rulings.
---

A gateway answers every call with an envelope. A success has the shape
`{ ok: true, outcome, data }`. A failure has the shape `{ ok: false, error: { code } }`. The gateway
logs error messages and never returns them, to keep diagnostic detail out of the response
contract. The outcome sits apart from the upstream's fields. It is a name such as `ok` or
`created`, never a status code.

```ts
type EnvelopeResponse =
  | { ok: true; outcome: string; data: unknown; meta?: EnvelopeMeta }
  | { ok: false; error: { code: ErrorCode }; meta?: EnvelopeMeta };
```

The dispatcher returns failures, including unexpected execution errors, as envelopes. This does
not cover failures outside the handler, such as initialisation or a failed Lambda invocation.
A caller must handle those separately from an `ok: false` response.

## Response metadata

Either response may also carry `meta`. This is what the gateway reports about a call alongside its
result, such as the upstream's own id for the request. The upstream's support team asks for that
id.

A gateway's schemas declare each name under `meta` with the schema of one scalar: a string, a
number, an integer or a boolean. It is never an object or a list. A driver reports a value through
its context, `ctx.meta(name, value)`, not in its result. This is because a driver that fails
throws, and a caller most needs what the driver learnt before it threw.

The runtime:

- keeps only the names the gateway declared
- validates each value against its schema
- returns the values that pass, on a failure as well as a success
- writes them to that call's log line

The runtime leaves out a value that fails validation. The log records the schema location that
refused it, never the value. The runtime also leaves out a name the gateway did not declare, and
logs it by name. The name
comes from the driver's own code, never from a caller or an upstream. Nothing reported in `meta`
can make a call fail.

Every part of `meta` is optional to a caller, and so is `meta` as a whole. A request has nothing to
report if the gateway refused it before it reached the upstream, or if its response never
arrived. A call
that timed out still reports what the driver recorded before the timeout.

`meta` is not a second channel for diagnostics. Only declared, validated scalars travel in it.

Between [versions](/flex-platform/gateways/compatibility/), a name may be added or removed. Every
name is optional, so a caller already handles one being absent. Codegen compares a name that stays
in the same way as an outcome's data, because both flow from the upstream to the caller.

For openapi-rest, the driver reads `meta` values from response headers. See
[Response metadata](/flex-platform/drivers/openapi-rest/metadata/).

## Error codes

`ERROR_CODES` in `@repo/gateway-core` defines each code and its health ruling. The table below
gives what each one means. A code is added or removed in
[a set order](/flex-platform/gateways/compatibility/#error-codes).

A defined code does not mean its control is implemented. Circuit breaking and gateway-side rate
limiting do not currently emit their reserved errors.

The driver decides which upstream responses produce which codes. See
[openapi-rest outcomes and errors](/flex-platform/drivers/openapi-rest/outcomes/).

| Code | Meaning | Health ruling |
|---|---|---|
| `INVALID_INPUT` | Envelope parsing or input schema validation failed, or the input carries a field the gateway sets from the caller token. | none |
| `OPERATION_NOT_FOUND` | The gateway does not define the requested operation. | none |
| `UNAUTHENTICATED` | The call carries no caller token: the domain didn't pass it on. Or its token chose [mocks](/flex-platform/frontdoor/caller-token/#verifying) that this function isn't: a mock its token didn't choose, or a gateway whose mock it did. | trust |
| `SECURE_SIGNATURE_INVALID` | The caller token fails a check: its form, algorithm, key, signature, audience, times or claims. The log names which. | trust |
| `NOT_FOUND` | The upstream has no matching record. | upstream success |
| `UPSTREAM_REJECTED` | The upstream refused the request. | upstream success |
| `UPSTREAM_ERROR` | The upstream failed to answer for a server or transport reason. | upstream failure |
| `UPSTREAM_TIMEOUT` | The attempt timed out or had no remaining budget. | upstream failure |
| `UPSTREAM_CONTRACT_VIOLATION` | The result failed outcome validation, or holds a field named `__proto__`. | upstream failure |
| `UPSTREAM_UNAVAILABLE` | A gateway availability control prevented an upstream call. | none |
| `RATE_LIMITED` | A rate limit rejected the call. This can be the gateway's own limit or the upstream's. | none |
| `INTERNAL` | An unexpected gateway error. | unhandled |

## Health rulings

The runtime classifies each result for upstream health and logs the classification as `signal`
on the [call's line](/flex-platform/gateways/logging/#a-calls-line). It does not yet operate a
circuit breaker.

- `NOT_FOUND` and `UPSTREAM_REJECTED` are answers from an upstream that is working, so they count
  as upstream success.
- Contract violations, timeouts and upstream errors count as upstream failures.
- Gateway-side rate limits and availability rejections are neutral. A control's own output must
  not feed back into it.
- An upstream 429 also maps to `RATE_LIMITED` and is also neutral. The gateway's own limit should
  sit below any upstream limit, so reaching an upstream limit is a gateway configuration problem.
- `INTERNAL` is unhandled: the gateway itself is at fault, such as when it can't read its secret.

## What reaches a log

A `GatewayError` declares that its message is safe to log, and the runtime records the message as
written.

The runtime logs any other error only as its source locations and the dispatcher step. It never
logs the error's message, name, properties, cause or stack text, because a library or a custom
handler can put a payload in any of them. The runtime reads the locations from V8's structured
stack frames, as file, line and column only.
