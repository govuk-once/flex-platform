---
title: Custom handlers
description: Replacing an operation's automatic mapping with a handler of your own.
---

An operation with a `handler` skips the automatic mapping. Make a handler with the driver's
`defineHandler`, and set it on the operation in the configuration. The usual place to write it is
a module next to the configuration.

The compiler checks the handler against the driver's handler type, which the definition exposes
through `HandlerOf`. That type is branded with the driver's `type`, and only `defineHandler`
produces it. So a plain function, or a handler written for another driver, is a type error on that
line. `defineHandler` also lets the author name the input type.

Handlers and the automatic mapping use the same client. Every upstream call still goes through
`ctx.upstream` once. Its transport errors are mapped, and the call is
[logged](/flex-platform/gateways/logging/#an-upstream-calls-line), the same way.

A handler returns only outcomes the operation's schemas declare. The driver derives those from
the [success statuses](/flex-platform/drivers/openapi-rest/outcomes/) alone. The handler reports
anything else as an error code, by throwing a `GatewayError`. If it returns an outcome of its own,
such as `unlinked`, outcome validation fails with `UPSTREAM_CONTRACT_VIOLATION`.

For example, an identity lookup's upstream might answer with a 409 for a user it holds no link
for. The status mapping reports a 409 as `UPSTREAM_REJECTED`. To a caller, the answer means there
is no such record, so a handler reports it as `NOT_FOUND`:

```ts
import { defineHandler } from "@repo/gateway-driver-openapi-rest";
import { GatewayError } from "@repo/gateway-runtime";

interface IdentityExchangeInput {
  requiredService: string;
  requestingService: string;
  requestingServiceUserId: string;
}

export default defineHandler(async (input: IdentityExchangeInput, client) => {
  const response = await client.request(client.prepare(input));
  if (response.status === 409) {
    throw new GatewayError("NOT_FOUND", "identity exchange: no link for the user");
  }
  return client.mapResponse(response);
});
```

The input annotation states what the operation's input schema describes. The runtime validates
the input against that schema before the handler runs. The outcomes the handler returns are
inferred. Both stay on the handler's type, so calling it with the wrong input is a type error.

## The client

| Method | Does |
|---|---|
| `prepare(input)` | Builds the operation's automatic request from an input, applying the mapping. |
| `request(call)` | Sends a request once and returns the raw status, headers and body. A 4xx or 5xx is not an error here. |
| `mapResponse(response)` | Applies the [status mapping](/flex-platform/drivers/openapi-rest/outcomes/) to a response already received. Throws the mapped `GatewayError` for an error status. |
| `invoke(call)` | `request` followed by `mapResponse`. |

After `request`, use `mapResponse` on the response you already have. Do not call `invoke` after
`request`, because it would send the request again and duplicate any write. For hand-written
calls, build paths with `encodePathParam`, which applies the single-segment rule.

## What codegen checks for a handler

A handler builds its own request, so codegen does not check what the automatic mapping would
need from its input schema. The handler decides about these:

- an unmapped field;
- a mapping naming a field the schema does not declare;
- a path parameter whose field the schema leaves optional;
- a `payload` the method could not carry.

Codegen still checks what the executor compiles for every operation:

- the template's parameters;
- the names a mapping takes;
- the headers authentication owns.

A handler that calls `prepare` is still bound by the mapping, and the runtime reports a violation
as `INTERNAL`. Nothing at generation time can tell a handler that calls `prepare` from one that
does not.

## Errors in a handler

If a handler throws its own error, anything other than a `GatewayError`, the runtime logs only
[where it was thrown](/flex-platform/gateways/responses/#what-reaches-a-log), and the call returns `INTERNAL`. When the diagnosis matters, throw a
`GatewayError` with a message that is safe to log.
