---
title: Schedules
description: Scripts a gateway runs on a schedule, their access to its secret, their context and what a run does.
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
| `timeout` | Optional. How long one run may take: a whole number of seconds, from `"1s"` to `"15m"`. |
| `secret` | Optional. The access to the gateway's secret that the entry grants its script: `"read"` or `"read-write"`. Left out, it grants none. |
| `run` | Required. The script: a function of [its context](#a-schedules-script). |

A schedule's name is letters and digits, starting with a lowercase letter, and 24 characters at
most. No two names may differ only by case.

A schedule has nothing to do with the gateway's driver or its operations, so a gateway with any
driver may declare one. [What codegen checks](/flex-platform/codegen/checks/#schedules) lists what
each entry is held to.

Declaring a schedule doesn't run it. Codegen checks the entry and generates nothing from it, and
no stack deploys it. [A run](#a-run) describes the runtime's handler for one, which nothing calls
yet.

## A schedule's script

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
| `log` | Where the script logs. Its lines follow the rule for a driver's [log lines](/flex-platform/gateways/configuration/#logging): never a credential, a payload value, or text an upstream wrote. |
| `fetch` | How the script reaches the network. Each call is held to `signal`. |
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

## A run

`createScheduleHandler(config, name)`, from `@repo/gateway-runtime/schedule`, is the Lambda
handler for one schedule. The gateway's own entry point imports only `@repo/gateway-runtime`, so
none of this reaches the gateway's bundle through the runtime.

The handler is built as the function starts, and stops it there if:

- the configuration declares no schedule under the name, or the entry has no function to run;
- `FLEX_SCHEDULE_TARGET` is unset or blank;
- the entry grants access, and `FLEX_UPSTREAM_SECRET_ARN` is unset or names a secret outside the
  function's region.

See [a schedule's function](/flex-platform/reference/environment/#a-schedules-function).

Each run is given the context its entry grants, whatever the script was written for. Its `signal`
aborts 500 ms before Lambda's deadline, as a gateway's request keeps time back. If the script is
still running then, the run fails without waiting for it, so the failure is logged before Lambda
stops the function. When a run ends, however it ends, the signal aborts, which ends any request
the script left open.

A run logs these lines, each under the gateway's `id` as `name`, with the schedule's name as
`schedule` and Lambda's request ID as `runId`:

| Message | Level | When |
|---|---|---|
| `Schedule run started` | info | Before the script is called. |
| `Schedule run finished` | info | The script resolved. With `durationMs`. |
| `Schedule run failed` | error | The script threw. With `durationMs` and `err`. |
| `Schedule run ran out of time` | error | The deadline came first. With `durationMs`. |

A script's own lines carry the same `schedule` and `runId`. Its fields are kept under `script`,
scalars only, so a field can't stand in for the runtime's own.

A `GatewayError` is logged as `err: { code, message }`, as written. Any other error is logged as
its source locations only, as a gateway's request logs one: see
[design constraint 4](/flex-platform/reference/design-constraints/). Then the handler throws an
error of its own, `Schedule "<name>" failed`, never the script's. Lambda's runtime logs whatever a
handler throws, message and stack, and counts the run in the function's `Errors` metric.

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
