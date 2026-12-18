---
title: Testing a domain
description: How a domain's tests call its routes through the SDK's test harness, in process or against the deployed domain, with each gateway answered by its mock.
---

A domain's tests call its routes through `createTestClient`, from
`@govuk-once/flex-domain-sdk/testing`. Each gateway the domain
[declares](/flex-platform/domains/configuration/#gateways) is answered by its
[mock](/flex-platform/gateways/fixtures/#in-a-domains-unit-tests), from the gateway's fixtures,
whether a handler or a [call route](/flex-platform/domains/configuration/#call-routes) makes the
call.

The same tests run two ways:

- **In process,** by default. The client runs the whole domain in the test's own process, as its
  function would. No request leaves the process, and no test needs AWS or an environment.
- **Against the deployed domain,** in a domain's pipeline, through the
  [test action](#against-the-deployed-domain). The client sends each request through the
  Frontdoor, each caller a new test user.

Every file that creates a test client is named `*.api.test.ts`, so the second way can run those
files alone. See [test files](#test-files).

```ts title="test/linked.api.test.ts"
import { createTestClient } from "@govuk-once/flex-domain-sdk/testing";
import { createMockUdpClient } from "@govuk-once/flex-gateway-udp-client/mock";
import { describe, expect, it } from "vitest";

import domain from "../src/domain.ts";

const client = await createTestClient(domain, {
  gateways: { udp: createMockUdpClient },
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

## The mocks

`gateways` gives each gateway the domain declares its mock, under the same name: the function the
gateway's client package exports from `./mock`, such as `createMockUdpClient`. The types require a
mock for every gateway the domain declares, each of the same gateway, so a test can't reach a
deployed one. `createTestClient` checks the same as it starts, and rejects with every problem it
finds. A domain that declares no gateway needs no options.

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

It takes, for each gateway by the name the domain gives it, the answer to each operation you choose
one for. An answer is one of:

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

## Test files

A file that creates a test client is named `*.api.test.ts`, and holds only tests that run both
ways. A domain's other tests, such as those of its own logic, keep any other name.

- **Every test runs in process** with the domain's usual command, such as `vitest run`, the
  `*.api.test.ts` files included.
- **Only the `*.api.test.ts` files run against the deployed domain,** through the test action,
  with a command such as `vitest run .api.test`. Vitest runs the files whose names contain the
  text it is given.

In such a file, a test changes what the domain does only through the harness: the mocks, the
answers it chooses, the callers and the request. A mock of the test's own, such as `vi.mock` of one of the domain's
modules, fake timers or a stubbed variable, reaches the domain in process, but never the deployed
function. Against the deployed domain, the test would fail, or pass without testing what it
says. A test that needs one is a unit test, in a file with any other name.

Lint can hold the files to this. With ESLint, refuse each in an override for them:

```js title="eslint.config.js"
{
  files: ["**/*.api.test.ts"],
  rules: {
    "no-restricted-properties": [
      "error",
      ...["mock", "doMock", "spyOn", "stubEnv", "stubGlobal", "useFakeTimers"].map(
        (property) => ({
          object: "vi",
          property,
          message: "An .api.test.ts file also runs against the deployed domain, which this never reaches.",
        }),
      ),
    ],
  },
}
```

## Against the deployed domain

A domain's pipeline runs its `*.api.test.ts` files against the domain it has just released, with
the platform's test action, in a step after the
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
[Frontdoor chooses their mocks](/flex-platform/frontdoor/lambda-edge/#choosing-mock-gateways), and
leaves the header out for a domain that declares no gateway. The path and query are the test's.
The origin is always the Frontdoor's, so a token is never sent anywhere else, and a redirect is
answered with, not followed.

What changes from in process:

- **The answer is the Frontdoor's.** A request the Frontdoor refuses is answered with its refusal,
  as a client would be.
- **Each caller is a test user.** The Frontdoor signs the caller token, and its pairwise ID is the
  test user's name, which is new each run.
- **The domain is the deployed one,** its function's deadline is its own, and its lines are in its
  function's log group, not the test's output.

Integration mode runs only in a GitHub Actions job, through the action. On a developer's machine,
the tests run in process.

## What reaches the function

The harness is its own entry. Nothing the SDK's index or the function imports imports it, so none
of it reaches the domain's function.
