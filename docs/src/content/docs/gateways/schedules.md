---
title: Schedules
description: Scripts a gateway runs on a schedule, their access to its secret, their context, what a run does and the lines it logs.
---

A gateway's configuration may declare scripts for the gateway to run on a schedule, each under a
name, in `schedules`:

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
| `timeout` | Optional. How long one run may take: a whole number of seconds, from `"1s"` to `"15m"`. `"60s"` when left out. |
| `secret` | Optional. The access to the gateway's secret that the entry grants its script: `"read"` or `"read-write"`. Left out, it grants none. |
| `run` | Required. The script: a function of [its context](#a-schedules-script), the default export of [its own module](#where-a-script-lives). |

A schedule's name is letters and digits, starting with a lowercase letter, and 24 characters at
most. No two names may differ only by case.

A schedule has nothing to do with the gateway's driver or its operations, so a gateway with any
driver may declare one. [What codegen checks](/flex-platform/codegen/checks/#schedules) lists what
each entry is held to.

Codegen checks the entry, and writes and bundles its
[entry point](/flex-platform/codegen/entry-point/#a-schedules-entry-point). The gateway's stack
[deploys it](#deploying-a-schedule), given the schedule's target in infra config.

## A schedule's script

A script is a function of one argument, its context, and it says which access to the secret it
was written for by the context it takes:

```ts title="schedules/rotateCredentials.ts"
import type { ScheduleContext } from "@repo/gateway-core";

export default async function rotateCredentials(
  ctx: ScheduleContext<"read-write">,
): Promise<void> {
  const secret = await ctx.secret.read();
  // …
  await ctx.secret.update({ apiPassword: password });
}
```

| Context member | Purpose |
|---|---|
| `access` | What the entry grants: `"none"`, `"read"` or `"read-write"`. |
| `signal` | Aborts shortly before the run's deadline. |
| `log` | Where the script logs. Its lines follow the rule for a driver's [log lines](/flex-platform/gateways/configuration/#logging): never a credential, a payload value, or text an upstream wrote. |
| `fetch` | How the script reaches the network. Each call is held to `signal`, and [logged](#a-runs-lines). |
| `target` | The schedule's own address, which its deployment gives it. It is set apart from the gateway's upstream target, and may be the same address. |
| `secret` | The gateway's secret. Only where the entry grants access. |

`secret.read()` returns the whole secret, from the store every time. `secret.update(changes)` is
there only for `"read-write"`. It changes the fields named, removes one given as `undefined`, and
leaves every other field as it was. See [the secret](#the-secret).

Nothing validates anything for a script. No schema describes what `fetch` returns, and nothing
holds what a script stores to the fields the gateway's driver reads. So a script checks an answer
before it uses it, and checks each value before it stores it. The gateway reads the same secret,
and fails if a field it needs is missing or malformed.

A script's access must be exactly what its entry grants. A script written to write the secret is
a type error in an entry that grants `"read"`. A script written to read it is a type error in an
entry that grants `"read-write"`, or that grants nothing. So the configuration, where access is
reviewed, states it in full.

## When a schedule runs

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

## Where a script lives

Each schedule's script is the default export of a module of its own, `schedules/<name>.ts` in the
gateway's package, which the configuration imports:

```ts title="gateway.config.ts"
import rotateCredentials from "./schedules/rotateCredentials.ts";
```

A schedule runs in a function of its own, and the two bundles keep apart what each doesn't run:

- A schedule's entry point imports its script's module, never the configuration. So the driver
  and the operations' handlers stay out of the schedule's bundle.
- The gateway's bundle holds each script's module as an empty one. So no script reaches the
  gateway's function, and a module that imports anything else from one fails the bundle.

Codegen refuses a schedule whose module is missing, or whose default export isn't the function its
entry sets as `run`. So a schedule's bundle runs the script the configuration declares, however
`run` is written.

Codegen checks a script's own imports no further. A script that imports the configuration, or a
handler, puts them back into its bundle.

Add `schedules/` to the package's `lint` script: its `tsconfig.json` already typechecks each script
through the configuration's import.

## A run

`createScheduleHandler`, from `@repo/gateway-runtime/schedule`, is the Lambda handler for one
schedule. It takes the gateway's `id`, the schedule's name and its access, which the generated
entry point writes in, and the script. The gateway's own entry point imports only
`@repo/gateway-runtime`, so none of this reaches the gateway's bundle through the runtime.

The handler is built as the function starts, and stops it there if:

- it has no gateway `id` or name, or no function to run;
- `FLEX_SCHEDULE_TARGET` or `FLEX_ENVIRONMENT` is unset or blank;
- the entry grants access, and `FLEX_UPSTREAM_SECRET_ARN` is unset or names a secret outside the
  function's region.

See [a schedule's function](/flex-platform/reference/environment/#a-schedules-function).

Each run is given the context its entry grants, whatever the script was written for. Its `signal`
aborts 500 ms before Lambda's deadline, as a gateway's request keeps time back. If the script is
still running then, the run fails without waiting for it, so the failure is logged before Lambda
stops the function. When a run ends, however it ends, the signal aborts, which ends any request
the script left open.

When a run fails, the handler throws an error of its own, `Schedule "<name>" failed`, never the
script's. Lambda's runtime logs whatever a handler throws, message and stack, and counts the run in
the function's `Errors` metric.

## A run's lines

A run writes JSON lines to the schedule's [log group](#deploying-a-schedule), in the platform's
[telemetry layout](/flex-platform/reference/telemetry/). Every line holds:

| Field | What it is |
|---|---|
| `gateway` | The gateway's `id` |
| `environment` | The environment the function runs in, from `FLEX_ENVIRONMENT` |
| `schedule` | The schedule's name |
| `traceId` | The run's trace ID, made for each run |
| `lambdaRequestId` | The invocation's request ID |
| `functionVersion` | The function's version |

A script's own lines carry the same fields. Its fields are kept under `script`, scalars only, so a
field can't stand in for the runtime's own.

A run logs these events:

| Event | When | Details | Level |
|---|---|---|---|
| `gateway_schedule_started` | The run started | None | info |
| `gateway_schedule_finished` | The script resolved | `durationMs` | info |
| `gateway_schedule_failed` | The script threw | `durationMs`, and a `GatewayError`'s `code` | error |
| `gateway_schedule_timed_out` | The deadline came first | `durationMs` | error |
| `gateway_schedule_secret_accessed` | The script read or wrote [the secret](#the-secret) | `action`, `read` or `write`, `durationMs`, and `reason` if it failed | info, or warn if it failed |
| `gateway_schedule_fetched` | A request the script made with `fetch` was answered, whatever its status, or failed | `durationMs`, and `reason` if it failed | info, or warn if it failed |

A `GatewayError` is logged with its message as written. Any other error is logged as its source
locations only: see [design constraint 4](/flex-platform/reference/design-constraints/). `reason`
is the error's name, such as `AccessDeniedException`. No line holds the secret, a request's
address, method or status, or an error's message.

## The secret

A script reads the gateway's secret, from the same `FLEX_UPSTREAM_SECRET_ARN` the gateway reads,
with no cache: a run is rare, and a cache would only hide a write made since. The secret must be a
JSON object, and nothing checks its fields.

An update reads the secret, makes the changes and writes the whole secret back as one new version,
with `PutSecretValue`. The AWS SDK retries a call that fails. A write carries one
`ClientRequestToken`, made once per update, so Secrets Manager takes a retry as the same write
rather than a second version. Nothing holds the secret between the read and the write, so two
updates at once may each lose the other's change.

A failed read or write is a `GatewayError` with a fixed message, and nothing of the SDK's error.

## Deploying a schedule

The gateway's stack deploys each schedule in the manifest codegen writes. Each needs an entry in
the gateway's [infra config](/flex-platform/infrastructure/config/), by the same name, giving its
target:

```ts
schedules: { rotateCredentials: { target: "https://api.example.gov.uk" } },
```

The target may be the same address as the gateway's own, written again. Its host must be in the
gateway's `hostnames`. Synth refuses a schedule with no entry, and an entry for a schedule the
configuration doesn't declare.

| Resource | Name and settings |
|---|---|
| Function | `gateway-schedule-<environment>-<id>-<name>`. The schedule's bundle alone, on Node.js 26 on arm64, with 1024 MB, as a gateway's, and the schedule's timeout. One run at a time. In the gateway's placement: its subnets and its security group. No version and no alias. |
| Schedule | An EventBridge Scheduler schedule of the same name, on the expression, in UTC, with no flexible window. It invokes the function as `gateway-schedule-<environment>-<id>-<name>-scheduler`, which may invoke that function alone. |
| Role | `gateway-schedule-<environment>-<id>-<name>-execution`. It may write its own log group, and use the secret as the entry grants. |
| Log group | `/flex/gateway/<environment>/<id>/schedule/<name>`, a `PlatformLogGroup`. |
| Failed-run alarm | `…-failed`: one failed run in a day. |
| Missed-run alarm | `…-missed`: a day with no run, for a schedule whose manifest entry says it runs every day. |

The names start `gateway-schedule-`, outside the prefix every domain may invoke and the network's
endpoints let through as a gateway's. See [the endpoints](/flex-platform/infrastructure/network/#endpoints).

The function's variables are `FLEX_ENVIRONMENT`, `FLEX_SCHEDULE_TARGET`, from config, and
`FLEX_UPSTREAM_SECRET_ARN` where the entry grants access. It isn't given the gateway's
`FLEX_UPSTREAM_TARGET` or any of the caller token's variables.

A failed run isn't run again, by Lambda or by Scheduler: a script may have changed an upstream's
credentials before it failed, and the next scheduled run is the one that sees how things stand.
An event Lambda hasn't started within 60 seconds is dropped. Neither alarm has actions yet.

| `secret` | What the role may do with the gateway's secret |
|---|---|
| Left out | Nothing. |
| `"read"` | Read it, through the network's `secretsmanager` endpoint alone. For an upstream's secret, decrypt it as the gateway may. |
| `"read-write"` | Read and write it, through the endpoint alone. Synth refuses this unless the gateway's stack creates the secret: an upstream's secret is the upstream's to change. |

A schedule with access is one of the secret's readers, which the secret's own policy names. See
[the secret](/flex-platform/reference/environment/#the-lambda-function).

Each function reserves one concurrent execution, so each schedule takes one from the account's
limit, which must leave 100 unreserved.

Removing a schedule keeps its log group, as every `PlatformLogGroup` is kept. Give a schedule a new
name rather than reusing one that was removed. Renaming a schedule makes a new function, role,
schedule and log group.

