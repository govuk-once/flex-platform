---
title: The entry point and bundle
description: The generated Lambda entry points, the gateway's and each schedule's, and what each bundle contains.
---

```js
// .gen/runtime/entry.js
import {
  createHandler,
  createLogger,
  createStartupLog,
  createStartupLogger,
  logCacheLoadsTo,
  readCallerTokenVerifier,
  readEnvironment,
  readUpstreamOptions,
  verifyingMockChoice,
} from "@repo/gateway-runtime";

import config from "../../gateway.config.ts";
import { meta, validators } from "./validators/index.js";

const { environment, functionVersion } = readEnvironment();
const startup = createStartupLogger(config.id, { environment, functionVersion });
const execute = await logCacheLoadsTo(startup, () =>
  config.driver.createExecutor(config, {
    ...readUpstreamOptions(),
    log: createStartupLog(startup),
  }),
);
const gateway = createHandler(config, {
  validators,
  meta,
  execute,
  verifyCallerToken: verifyingMockChoice(readCallerTokenVerifier(), config.id, "gateway"),
  logger: createLogger(config.id, environment),
});

export const handler = (event, context) =>
  gateway(event, {
    deadline: { remainingMs: () => context.getRemainingTimeInMillis() },
    clientContext: context.clientContext,
    lambdaRequestId: context.awsRequestId,
    functionVersion: context.functionVersion,
  });
```

`createHandler` reaches no AWS service and writes no log of its own. What does is passed to it:
the executor, the caller token's verifier and the logger. So the mock's entry passes its own
executor, which the handler also gives the answers the caller
[chose](/flex-platform/gateways/fixtures/#choosing-an-answer), and a [client package's mock](/flex-platform/gateways/fixtures/#in-a-domains-unit-tests)
passes a verifier and a logger that need neither AWS nor pino.

This module is the same for every gateway. The driver comes with the configuration and builds its
own executor, so the entry point names no driver package and no transport. If an entry point would
need to know about a specific driver or gateway, that is a design error.

The entry point is the only place that reads the environment:

- `readEnvironment` reads `FLEX_ENVIRONMENT` and `AWS_LAMBDA_FUNCTION_VERSION`.
- `readUpstreamOptions` reads `FLEX_UPSTREAM_TARGET` and `FLEX_UPSTREAM_SECRET_ARN`.
- `readCallerTokenVerifier` reads the caller token's `FLEX_CALLER_TOKEN_KEYS_TABLE`,
  `FLEX_CALLER_TOKEN_KEYS_ENDPOINT` and `FLEX_CALLER_TOKEN_AUDIENCE`. The verifier reads no key
  until the first call.

The handler is built while the module loads, in Lambda's initialisation phase. So the operations
compile, and the secret is retrieved and validated, before the handler takes an event. A failure
at that point happens outside the handler's error envelope. Codegen doesn't check the deployed
environment, so this is where a missing or invalid secret shows up.

The handler is the only export. A gateway runs on Lambda, and the platform is its only caller.

The entry point is JavaScript, not TypeScript, for the same reason the validators have no
declaration files: a TypeScript module could not import them.

## The bundle

`.gen/runtime/bundle.mjs` is `entry.js` and everything it imports, bundled by esbuild as ESM for
Node 26. Its handler is `bundle.handler`.

The bundle includes everything the handler imports except Node's builtins. This includes the AWS
SDK, even though the Lambda runtime ships its own copy. An import left out of the bundle would be
resolved from the runtime's copy, at the version AWS last patched in. Every other dependency here
is pinned exactly.

A bundled CommonJS dependency reaches Node's builtins through `require`, which an ES module does
not have. So the bundle starts by creating its own `require` from `node:module`. Without it, the
bundle would throw as soon as it loaded, and the gateway would not start.

The bundler follows every import from the configuration, including dynamic imports. So anything a
configuration or driver definition imports is deployed. This is why a driver gives the module that
derives its schemas as a URL and does not import it. See
[The driver contract](/flex-platform/drivers/contract/#deriveschemasmodule).

Each schedule's script reaches the gateway's bundle through the configuration's import, so the
gateway's bundle holds each `schedules/<name>.ts` as an empty module instead. See
[where a script lives](/flex-platform/gateways/schedules/#where-a-script-lives).

## A schedule's entry point

Each schedule gets an entry point and a bundle of its own, in `.gen/schedules/<name>/`:

```js
// .gen/schedules/rotateCredentials/entry.js
import { createScheduleHandler } from "@repo/gateway-runtime/schedule";
import run from "../../../schedules/rotateCredentials.ts";

export const handler = createScheduleHandler({
  gatewayId: "dvla",
  name: "rotateCredentials",
  secret: "read-write",
  run,
});
```

It imports the schedule's script and never the configuration, so neither the driver nor the
operations' handlers are bundled with it. Codegen writes in what the handler needs of the
configuration: the gateway's `id`, the schedule's name and its access, through `JSON.stringify`.
[A run](/flex-platform/gateways/schedules/#a-run) says what the handler reads and does.

`createScheduleHandler` takes Lambda's own context as the invocation, so the handler is exported
as it is. Its bundle is built as the gateway's is, with the same `require`.

`.gen/schedules/manifest.json` lists every schedule, by name, with every default applied:

```json
{
  "schedules": [
    {
      "name": "rotateCredentials",
      "description": "Changes the upstream password and API key",
      "schedule": "cron(0 3 * * ? *)",
      "timeoutSeconds": 60,
      "secret": "read-write",
      "daily": true
    }
  ]
}
```

| Field | Value |
|---|---|
| `timeoutSeconds` | The entry's `timeout`, in seconds, or 60 when it has none. |
| `secret` | `"none"`, `"read"` or `"read-write"`, never left out. |
| `daily` | Whether the schedule runs at least once every day: its day, month and year fields are each `*` or `?`. |

The manifest holds every default, so its reader applies none of the configuration's rules, and
never parses an expression. It is written for a gateway with no schedules too, as an empty list, so
a reader can tell such a gateway from one codegen hasn't run for.

