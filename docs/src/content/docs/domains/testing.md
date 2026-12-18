---
title: Testing a domain
description: How a domain's tests call its routes through the SDK's test harness, in process or against the deployed domain, with each gateway answered by its mock or by the deployed gateway.
---

A domain's tests call its routes through `createTestClient`, from
`@govuk-once/flex-domain-sdk/testing`. Each test client says whether each gateway the domain
[declares](/flex-platform/domains/configuration/#gateways) is mocked, and so answered by its
[mock](/flex-platform/gateways/fixtures/#in-a-domains-tests) from the gateway's fixtures, or
deployed, and so answered by the environment's own gateway. That holds whether a handler or a
[call route](/flex-platform/domains/configuration/#call-routes) makes the call.

A test client sends its requests one of two ways:

- **In process.** The client runs the whole domain in the test's own process, as its function
  would. No request leaves the process, and no test needs AWS or an environment. Every gateway is
  mocked.
- **Against the deployed domain,** in a domain's pipeline, through the
  [test action](#against-the-deployed-domain). The client sends each request through the
  Frontdoor, each caller a new test user.

The name of the file a client is created in says which ways it runs. See
[test files](#test-files).

```ts title="test/linked.api.test.ts"
import { createTestClient } from "@govuk-once/flex-domain-sdk/testing";
import { describe, expect, it } from "vitest";

import domain from "../src/domain.ts";

const client = await createTestClient(domain, {
  gateways: "mocked",
  callers: ["bob"],
});

describe("GET /v1/linked/{service}", () => {
  it("says when the caller hasn't linked the service", async () => {
    // UDP's fixture answers NOT_FOUND for this service.
    const response = await client.get("/v1/linked/mock-not-linked");

    expect(await response.json()).toEqual({ linked: false });
  });

  it("answers each caller as themselves", async () => {
    const mine = await (await client.get("/v1/me")).json();
    const bobs = await (await client.as("bob").get("/v1/me")).json();

    expect(bobs).not.toEqual(mine);
  });
});
```

## Test files

A domain has three kinds of test file:

| File | Runs | Its test clients |
|---|---|---|
| `*.api.test.ts` | In process, and against the deployed domain | Mock every gateway |
| `*.e2e.test.ts` | Against the deployed domain only | Call at least one deployed gateway |
| Any other name, such as `*.test.ts` | In process only | None. A test of the domain's own logic, which may mock anything |

An api test checks what the domain's handlers do with each answer a gateway can give, and runs the
same against the deployed domain, where the Frontdoor, the function and its permissions are real.
An e2e test checks the domain against the upstreams themselves. See
[end-to-end tests](#end-to-end-tests).

Name each file for its kind. The test action's commands, and a domain's test runner, choose the
files to run by their names, and `createTestClient` holds each file to its kind, as
[the file check](#the-file-check) describes.

## Gateways

`gateways` says how a test client reaches each gateway the domain declares. It has no default:

```ts
createTestClient(domain, { gateways: "mocked" });
createTestClient(domain, { gateways: "deployed" });
createTestClient(domain, { gateways: { udp: "deployed", dvla: "mocked" } });
```

It takes `"mocked"` or `"deployed"` for every gateway, or one of them for each, by the name the
domain gives it. An object names every gateway the domain declares, and no other. The types
require that, and `createTestClient` checks the same as it starts, rejecting with every problem it
finds. A domain that declares no gateway needs no options.

- **A mocked gateway** answers through its mock. The harness loads the mock through the gateway's
  client function, as its `mock`, so a test imports nothing for it. In process, the mock answers in
  the test's own process. Against the deployed domain, the Frontdoor
  [chooses its deployed mock](/flex-platform/frontdoor/lambda-edge/#choosing-mock-gateways). Both
  answer from the same fixtures, so a test passes the same either way. A client package too old to
  carry `mock` is refused.
- **A deployed gateway** is the environment's own, which only a request through the Frontdoor
  reaches. A client that calls one rejects in process.

A helper that creates a test client can take the choice from the test that calls it.
`TestGateways<typeof domain>` is the type of `gateways` for a domain:

```ts title="test/client.ts"
import {
  createTestClient,
  type TestGateways,
} from "@govuk-once/flex-domain-sdk/testing";

import domain from "../src/domain.ts";

export const testClient = (
  gateways: TestGateways<typeof domain>,
  callers?: readonly string[],
) =>
  createTestClient(domain, {
    gateways,
    ...(callers === undefined ? {} : { callers }),
  });
```

## The file check

As `createTestClient` starts, it finds the file it was created in: the nearest file on the call
stack named as a test, `*.test.ts` or `*.test.js` and their kin, so a helper on the way is passed
over. It reads the stack's file names from V8's structured frames, and never its text. Then:

| The file | The gateways | `createTestClient` |
|---|---|---|
| `*.api.test.ts` | All mocked | Runs |
| `*.api.test.ts` | Any deployed | Rejects: mock the gateway, or name the file `*.e2e.test.ts` |
| `*.e2e.test.ts` | Any deployed | Runs, against the deployed domain only |
| `*.e2e.test.ts` | All mocked | Rejects: mark one deployed, or name the file `*.api.test.ts` |
| Any other test file | Any | Rejects, with the name the file should have |

A domain that declares no gateway has none to call deployed, so its tests are api tests.

The check runs before the client decides how to send, so an api test that calls a deployed gateway
is told to mock it or be an e2e test, rather than only that it can't run in process.

Which file it finds depends on where the client is created. Where no test file is on the call
stack, it checks nothing:

- A client created by a helper is checked against the test file that called the helper. A helper
  that creates it after an `await` is traced back to a caller that awaits the helper, as a test
  awaits its client.
- A client created as a shared module loads is checked against the test file that imported the
  module. With Vitest's `isolate: false`, the module loads once, so the client is checked against
  the first such file, and the later ones share it unchecked.
- A client created in a runner's `setupFiles` or `globalSetup`, or from a callback a timer runs,
  has no test file on the stack, so it isn't checked.

## Callers

Every request is from a caller, and a test names callers rather than their IDs. There is always a
default caller, `default`. `callers` names up to four others, and `client.as(name)` sends as one of
them. `createTestClient` rejects a name given twice, `default`, or more than four, and `as` throws
for a name it wasn't given.

In process, each request carries a fresh [caller token](/flex-platform/frontdoor/caller-token/), as
the Frontdoor sends one:

- `pairwiseId` is the caller's name, and `pushId` is the name followed by `-push-id`;
- `service` is `app`;
- `domain` is the domain's `name`;
- `mockGateways` names every mocked gateway, so each mock answers;
- `mockAnswers` holds any answers the test [chose](#choosing-an-answer);
- `iat` and `exp` give it a minute's life from when it is sent;
- its signature is one of the right length, which nothing checks. A unit test has no key.

A test asserts on what the domain answers, never on a caller's IDs, which the platform sets.

## Choosing an answer

A mock answers from its gateway's fixtures. To test what the domain does with another answer, such as
a failure, choose it with `answering`:

```ts
const firstVisit = client.answering({
  udp: { getNotificationPreferences: "NOT_FOUND" },
});

it("creates the caller's record on their first visit", async () => {
  expect((await firstVisit.get("/v1/users/me")).status).toBe(200);
});

it("says when the record can't be created", async () => {
  const rejected = firstVisit.answering({
    udp: { createUser: "UPSTREAM_REJECTED" },
  });

  expect((await rejected.get("/v1/users/me")).status).toBe(502);
});
```

It takes, for each mocked gateway by the name the domain gives it, the answer to each operation you
choose one for. A deployed gateway answers as itself, so it takes none, and a client that mocks no
gateway has no `answering`. An answer is one of:

- **an error code** that a call to the gateway can fail with, such as `NOT_FOUND` or
  `UPSTREAM_TIMEOUT`. Every operation takes [any of them](/flex-platform/gateways/fixtures/#fixtures);
- **the name of an answer** in the operation's fixture, such as `mock-no-push-id`, for one that holds
  data. The test can't give data of its own. If you need an answer no fixture has, add it to the
  [gateway's fixtures](/flex-platform/gateways/fixtures/#choosing-an-answer).

The types list what each operation takes. `answering` throws for anything else, with every problem it
finds, and for more answers than fit in the 1,024 characters the
[Frontdoor takes](/flex-platform/frontdoor/lambda-edge/#choosing-answers).

It returns a new client, and the one it is called on still answers as it did, so one test's choice
never reaches another. The new client:

- keeps the caller, and `as` keeps the answers;
- keeps the answers already chosen, and replaces one for the same operation;
- gives the chosen answer to every call of that operation, whatever its input. An operation with none
  answers from its fixture.

It works the same in process and [against the deployed domain](#against-the-deployed-domain).

## Requests

`get` and `delete` take a path. `post`, `put` and `patch` take a path and a body, sent as JSON.
Each of those three says it is JSON even when no body is given, since the
[Frontdoor refuses](/flex-platform/frontdoor/cloudfront-function/#the-checks) one that doesn't. Each returns
the `Response` the domain's function would have answered with.

In process, the first request is a cold start, and every request has 10 seconds before its
[deadline](/flex-platform/domains/lambda-handler/#the-deadline). The domain's lines are written
where its function writes them, to standard output, so a test shows them.

## Running the tests

`testTarget`, from `@govuk-once/flex-domain-sdk/testing/target`, says where a test client sends:
`"deployed"` once the [test action](#against-the-deployed-domain) has set
`FLEX_TEST_PIPELINE_API`, and `"in-process"` otherwise. It is its own entry, which loads nothing of
the harness, for a test runner's configuration. With Vitest, leave e2e tests out where they can't
run:

```ts title="vitest.config.ts"
import { testTarget } from "@govuk-once/flex-domain-sdk/testing/target";
import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    exclude: [
      ...configDefaults.exclude,
      // E2E tests run only against the deployed domain, through the platform's test action.
      ...(testTarget() === "deployed" ? [] : ["**/*.e2e.test.ts"]),
    ],
  },
});
```

`configDefaults.exclude` keeps what Vitest leaves out by default, such as `node_modules`. Then:

- **`vitest run`** runs every test in process, the e2e tests aside. A domain's test script needs
  nothing else.
- **`vitest run .api.test`** and **`vitest run .e2e.test`** run each kind against the deployed
  domain, through the test action. Vitest runs the files whose names contain the text it is given.

Without the exclusion, an e2e test run in process fails, saying it runs only against the deployed
domain.

In an api or an e2e test, a test changes what the domain does only through the harness: the
gateways, the answers it chooses, the callers and the request. A mock of the test's own, such as
`vi.mock` of one of the domain's modules, fake timers or a stubbed variable, never reaches the
deployed function. Against the deployed domain, the test would fail, or pass without testing what
it says. A test that needs one is a unit test, in a file with any other name.

Lint can hold the files to this. With ESLint, refuse each in an override for them:

```js title="eslint.config.js"
{
  files: ["**/*.api.test.ts", "**/*.e2e.test.ts"],
  rules: {
    "no-restricted-properties": [
      "error",
      ...["mock", "doMock", "spyOn", "stubEnv", "stubGlobal", "useFakeTimers"].map(
        (property) => ({
          object: "vi",
          property,
          message: "This file runs against the deployed domain, which this never reaches.",
        }),
      ),
    ],
  },
}
```

## Against the deployed domain

A domain's pipeline runs its api and e2e tests against the domain it has just released, with the
platform's test action, in steps after the
[release action's](/flex-platform/domains/releasing/#the-release-action):

```yaml
release:
  runs-on: ubuntu-latest
  environment: development
  permissions:
    contents: read
    id-token: write
  steps:
    # Check out, install and build, then:
    - uses: govuk-once/flex-platform/domains/release-action@<a commit's full SHA>
      with:
        domain: example
    - uses: govuk-once/flex-platform/domains/test-action@<a commit's full SHA>
      with:
        command: pnpm exec vitest run .api.test
    - uses: govuk-once/flex-platform/domains/test-action@<a commit's full SHA>
      with:
        command: pnpm exec vitest run .e2e.test
```

The action runs `command` in bash, with `FLEX_TEST_PIPELINE_API` set to the pipeline API's
address, and fails the step when it fails. It takes:

| Input | Default | What it is |
|---|---|---|
| `command` | | The command that runs the tests, whatever runs them |
| `api` | platform-prod's | The [pipeline API's](/flex-platform/domains/release-pipeline/#the-pipeline-api) address, as the release action's `api` |
| `working-directory` | `.` | Where the command runs |

The job needs what the release action's does: its GitHub environment, named for the platform's
environment, and the permission `id-token: write`. The action fails at once without the
permission. The environment must
[trust test users](/flex-platform/infrastructure/overview/#test-users).

With `FLEX_TEST_PIPELINE_API` set, `createTestClient`:

1. asks GitHub for the job's token, made out to the pipeline API, and reads the environment from it;
2. asks the pipeline API for a [new test user](/flex-platform/domains/release-pipeline/#test-users)
   for each of its callers, as the job;
3. gives each caller a token, in the order the client names them, `default` first.

The API answers with the tokens and the environment's Frontdoor. Each test client has users of its
own, so files running at the same time never share one, and no run's stored state is another's.
`createTestClient` rejects, with the API's reason and its ID for the request, if the API makes
none. A client has at most five callers, `default` included, in process too, so a suite that passes
there can run here. A token lasts an hour, the pool's default, and the client doesn't refresh one.

Each request goes to `<Frontdoor>/app/<domain>/<path>`, with the caller's token as
`authorization`. It names the mocked gateways in `x-flex-mock-gateways`, with any answers the test
chose, so the
[Frontdoor chooses their mocks](/flex-platform/frontdoor/lambda-edge/#choosing-mock-gateways). It
leaves the header out when no gateway is mocked, and every gateway it doesn't name answers as
itself. The path and query are the test's. The origin is always the Frontdoor's, so a token is
never sent anywhere else, and a redirect is answered with, not followed.

What changes from in process:

- **The answer is the Frontdoor's.** A request the Frontdoor refuses is answered with its refusal,
  as a client would be.
- **Each caller is a test user.** The Frontdoor signs the caller token, and its pairwise ID is the
  test user's name, which is new each run.
- **The domain is the deployed one,** its function's deadline is its own, and its lines are in its
  function's log group, not the test's output.

Tests run against the deployed domain only in a GitHub Actions job, through the action. On a
developer's machine, the api tests run in process, and the e2e tests can't run.

## End-to-end tests

An e2e test calls at least one gateway as the environment deploys it, so its requests reach the
upstream behind it. It checks what no mock can: that the domain and the upstream agree on what a
call means and what it answers.

```ts title="test/linking.e2e.test.ts"
import { createTestClient } from "@govuk-once/flex-domain-sdk/testing";
import { expect, it } from "vitest";

import domain from "../src/domain.ts";

const client = await createTestClient(domain, {
  gateways: { udp: "deployed", dvla: "mocked" },
  callers: ["bob"],
});

it("keeps each caller's preferences their own", async () => {
  await client.put("/v1/preferences", { reminders: true });

  expect(await (await client.as("bob").get("/v1/preferences")).json()).toEqual({
    reminders: false,
  });
});
```

- **It runs only where test users can,** in an environment that trusts the
  [test user pool](/flex-platform/infrastructure/overview/#test-users).
- **Each run's callers are new.** An upstream holds nothing for them, so a test creates what it
  reads, through the domain's own routes.
- **A gateway can stay mocked.** Mock one whose upstream can't serve a test user, or can't be made
  to give the answer a test needs, and choose its answers with
  [`answering`](#choosing-an-answer).

## What reaches the function

The harness is its own entry, and so is `testing/target`. Nothing the SDK's index or the function
imports imports either, so none of it reaches the domain's function. A gateway's mock is loaded only
through its client function's `mock`, which only the harness calls.
