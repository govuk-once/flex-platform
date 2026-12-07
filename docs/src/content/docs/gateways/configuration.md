---
title: Configuring a gateway
description: defineGateway, operation fields, policy, payload logging, secure bindings and schedules.
---

A gateway package holds a `gateway.config.ts` file. Its default export is a `defineGateway` call.
`defineGateway` keeps the operation and schedule names in the inferred type, and fills in policy
defaults. The
[UDP gateway](https://github.com/govuk-once/flex-platform/blob/main/gateways/services/udp/gateway.config.ts)
describes the User Data Platform API using the
[openapi-rest driver](/flex-platform/drivers/openapi-rest/overview/):

```ts
import { defineGateway } from "@repo/gateway-config";
import { apiKey, fromSecret, openapiRest, sigV4 } from "@repo/gateway-driver-openapi-rest";

export default defineGateway({
  id: "udp",
  description: "User Data Platform gateway",
  driver: openapiRest({
    spec: "https://raw.githubusercontent.com/govuk-once/user-data-platform/8472d85dbb8028300de71fb867b9a3e17d578196/docs/openapi.yml",
    target: fromSecret("apiUrl"),
    auth: [
      apiKey({ header: "x-api-key", key: fromSecret("apiKey") }),
      sigV4({
        service: "execute-api",
        region: fromSecret("region"),
        role: {
          arn: fromSecret("consumerRoleArn"),
          externalId: fromSecret("externalId", { optional: true }),
          sessionName: "consumer-session",
        },
      }),
    ],
  }),
  operations: {
    createUser: {
      description: "Create User Record",
      upstream: "POST /v1/user",
    },
    getIdentityExchange: {
      description: "Look up a linked identity record for a different service",
      upstream: "GET /v1/identity/exchange",
      parameters: {
        requiredService: { in: "query" },
        requestingService: { in: "header", name: "requesting-service" },
        requestingServiceUserId: { in: "header", name: "requesting-service-user-id" },
      },
    },
    // …and each of UDP's other operations.
  },
});
```

The type checker checks the shape of a configuration as well as its content. A misspelled
operation, gateway or driver field is a type error at `defineGateway` or the driver helper. Nothing
silently ignores it.

| Gateway field | Purpose |
|---|---|
| `id` | Required. 1 to 32 lowercase letters, digits and hyphens. It starts with a letter and does not end with a hyphen. It names the gateway's function and its client package. See [What codegen checks](/flex-platform/codegen/checks/). |
| `description` | Optional description. |
| `driver` | Required driver definition. It decides which extra operation fields you can use. |
| `policy` | Optional overrides for `standardPolicy` defaults. |
| `schedules` | Optional [schedules](#schedules), by name. |

| Operation field | Purpose |
|---|---|
| Driver-specific fields | Defined by the driver type, such as `upstream` and `parameters` above. |
| `description` | Optional description. The call contract writes it above the operation's types. |
| `log` | Optional allowlists of input and output fields. |
| `secure` | Optional mappings from input paths to envelope secure-value keys. |
| `handler` | Optional custom handler, made with the driver's `defineHandler` and typed against the driver. The runtime and CLI ignore it. The driver's executor calls it. |

A configuration never names an ARN, an address or a secret value. Importing a configuration never
touches the environment or AWS, because codegen loads it without either. Deployment values come
from the [environment](/flex-platform/reference/environment/).

## Policy

The policy bounds how long an upstream call may take. It also holds settings for a circuit
breaker and a rate limit.

| Field | Default | Enforced |
|---|---|---|
| `upstreamTimeout` | `"10s"` | Yes |
| `circuitBreaker.threshold` | 5 | No |
| `circuitBreaker.duration` | `"120s"` | No |
| `rateLimit.rps` | None | No |

`upstreamTimeout` accepts a positive duration such as `"500ms"`, `"3s"` or `"1m"`. `defineGateway`
fills in the defaults from `standardPolicy`. The current runtime does not enforce the circuit
breaker or rate limit fields, or check their values.

A request's budget is the time the Lambda invocation has left, less 500 ms that the gateway keeps
to answer. An upstream attempt uses the timeout or the remaining budget, whichever is smaller. If
the budget has run out, the runtime does not dispatch the call.

Only an upstream call made through `ctx.upstream` is held to the timeout and the budget. Work that a
[custom handler](/flex-platform/drivers/openapi-rest/handlers/) does outside one has no timeout of
its own. Only the invocation's own time limit stops it.

## Logging

`log.input` and `log.output` choose which request and response payload fields go into response
logs. If an allowlist is left out, the gateway logs no payload fields from that side.

```ts
log: {
  input: ["recordId"],
  output: ["status", "address.postcode", "results.*.name"],
}
```

Paths use dot notation. A wildcard expands across array entries or object values.

The gateway logs only scalar values:

- It drops a path that resolves to an object or array.
- It drops a number JSON cannot write. `NaN` and the infinities would appear in a log as null.
  That would look like a field that was null, not one that was not logged.
- It logs a field that is null as null.

Name `address.postcode`, not `address`, so that new nested fields are not logged automatically.

The allowlists control only payload fields. Diagnostic messages need separate care, and must not
include sensitive values.

- If input fails validation, the log records the schema locations that rejected it and the
  keywords' own messages. It never records a path into the input. With a dictionary schema, the
  parts of such a path come from the caller's keys, and no allowlist selected those.
- The operation name also comes from the caller, until it matches a configured operation. If a
  request names no configured operation, its log line has no `operation` field. The message does
  not repeat the name the request sent. A recognised name belongs to the gateway, so the gateway
  logs it.

## Secure bindings

A binding sets an input field to a claim of the
[caller token](/flex-platform/frontdoor/caller-token/). The gateway has already verified the token
by this step. Bindings keep a domain to its own caller's records. Any domain may call any gateway,
so without a binding a domain could ask for any user.

```ts
secure: { requestingService: "service", requestingServiceUserId: "pairwiseId" }
```

The key is an exact dot path into the input. The value is a claim, one of `SECURE_CLAIMS` in
`@repo/gateway-core`:

- `pairwiseId`: the caller's access token `username`
- `service`: the service whose namespace that ID is in
- `pushId`: the ID the caller's notifications are pushed to

Bind `pairwiseId` and `service` wherever an upstream takes both, because an ID read in another
service's namespace names someone else.

A caller never sends a bound field. The [call contract](/flex-platform/codegen/call-contract/)
leaves it out of the operation's input, and the gateway sets it from the claim before it validates
the input. So a domain names nothing about its caller, and has no field in which to name someone
else. If the input carries a bound field, even with the claim's own value, the gateway answers with
`INVALID_INPUT`. The log names the path and the claim, never a value.

A field on the path to a bound one, such as `payload` for `payload.appId`, is the caller's to send
while it holds fields of the caller's own. If it holds nothing else, the contract leaves it out
too, and the gateway creates it. So an operation whose every field is bound takes an empty input,
which a domain can leave out of the call.

Adding a binding to an operation takes a field out of its input, so a caller that sends it starts
to fail. Codegen doesn't catch this, because the schemas don't change. See
[what the comparison does not attempt](/flex-platform/gateways/compatibility/#what-the-comparison-does-not-attempt).

Codegen refuses a binding to anything but a claim. It also refuses a binding of a field that the
input schema doesn't declare as a required string, all the way down its path. Every claim is a
string, and the call contract can only leave out a field that the schema declares by name. The
handler refuses malformed and wildcard paths when it is created, and any path through
`__proto__`, which no schema can declare.

Each operation that acts for a user binds the fields that name the user, or says why it can't. A
field that holds the user's ID at another service can't be bound, because no claim vouches for it.

## Schedules

`schedules` declares scripts for the gateway to run on a schedule, each under a name:

```ts
schedules: {
  rotateCredentials: {
    description: "Changes the upstream password and API key",
    schedule: "cron(0 3 * * ? *)",
    timeout: "60s",
    secret: "read-write",
    run: rotateCredentials,
  },
},
```

| Schedule field | Purpose |
|---|---|
| `description` | Required. What the schedule does, in 1 to 512 characters. |
| `schedule` | Required. [When it runs](#when-a-schedule-runs), as a cron expression in UTC. |
| `timeout` | Optional. How long one run may take: a whole number of seconds, from `"1s"` to `"15m"`. |
| `secret` | Optional. The access to the gateway's secret that the entry grants its script: `"read"` or `"read-write"`. Left out, it grants none. |
| `run` | Required. The script: a function of [its context](#a-schedules-script). |

A schedule's name is letters and digits, starting with a lowercase letter, and 24 characters at
most. No two names may differ only by case.

A schedule has nothing to do with the gateway's driver or its operations, so a gateway with any
driver may declare one. [What codegen checks](/flex-platform/codegen/checks/#schedules) lists what
each entry is held to.

Declaring a schedule doesn't run it. Codegen checks the entry and generates nothing from it, and
no stack deploys it.

### A schedule's script

A script is a function of one argument, its context, and it says which access to the secret it
was written for by the context it takes:

```ts
import type { ScheduleContext } from "@repo/gateway-core";

export async function rotateCredentials(ctx: ScheduleContext<"read-write">): Promise<void> {
  const secret = await ctx.secret.read();
  // …
  await ctx.secret.update({ apiPassword: password });
}
```

| Context member | Purpose |
|---|---|
| `access` | What the entry grants: `"none"`, `"read"` or `"read-write"`. |
| `signal` | Aborts shortly before the run's deadline. |
| `log` | Where the script logs. Its lines follow the rule for a driver's [log lines](#logging): never a credential, a payload value, or text an upstream wrote. |
| `fetch` | How the script reaches the network. Each call is held to `signal`. |
| `target` | The schedule's own address, which its deployment gives it. It is set apart from the gateway's upstream target, and may be the same address. |
| `secret` | The gateway's secret. Only where the entry grants access. |

`secret.read()` returns the whole secret, from the store every time. `secret.update(changes)` is
there only for `"read-write"`. It changes the fields named, removes one given as `undefined`, and
leaves every other field as it was.

Nothing validates anything for a script. No schema describes what `fetch` returns, and nothing
holds what a script stores to the fields the gateway's driver reads. So a script checks an answer
before it uses it, and checks each value before it stores it. The gateway reads the same secret,
and fails if a field it needs is missing or malformed.

A script's access must be exactly what its entry grants. A script written to write the secret is
a type error in an entry that grants `"read"`. A script written to read it is a type error in an
entry that grants `"read-write"`, or that grants nothing. So the configuration, where access is
reviewed, states it in full.

### When a schedule runs

`schedule` is `cron(minutes hours day-of-month month day-of-week year)`, read in UTC. The fields
are separated by one space each.

| Field | Accepts |
|---|---|
| Minutes | 0 to 59 |
| Hours | 0 to 23 |
| Day of month | 1 to 31, or `?` |
| Month | 1 to 12 |
| Day of week | 1 to 7, where 1 is Sunday, or `?` |
| Year | `*` only |

Each field but the year takes `*`, a number, a range such as `9-17`, or a list of numbers and
ranges such as `1,15`. Exactly one of the two day fields is `?`, which leaves the day to the
other. So `cron(0 3 * * ? *)` runs at 03:00 every day, and `cron(0,30 9-17 ? * 2-6 *)` runs every
half hour from 09:00 to 17:30, Monday to Friday.

Anything else is refused: steps (`/`), names such as `MON` or `JAN`, `L`, `W` and `#`, and the
`rate(...)` and `at(...)` forms. The subset is small so that the next run can be worked out from
the expression alone. Accepting more later breaks no configuration.
