---
title: Testing a domain
description: How a domain's tests call its routes in process through the SDK's test harness, with each gateway answered by its mock.
---

A domain's tests call its routes through `createTestClient`, from
`@govuk-once/flex-domain-sdk/testing`. The client runs the whole domain in the test's own process,
as its function would, and each gateway the domain
[declares](/flex-platform/domains/configuration/#gateways) is answered by its
[mock](/flex-platform/gateways/fixtures/#in-a-domains-unit-tests), from the gateway's fixtures. No
request leaves the process, and no test needs AWS or an environment.

```ts title="test/domain.test.ts"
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
default caller, `default`. `callers` names any others, and `client.as(name)` sends as one of them.
`createTestClient` rejects a name given twice, or `default`, and `as` throws for a name it wasn't
given.

Each request carries a fresh [caller token](/flex-platform/frontdoor/caller-token/), as the
Frontdoor sends one:

- `pairwiseId` is the caller's name, and `pushId` is the name followed by `-push-id`;
- `service` is `app`;
- `domain` is the domain's `name`;
- `mockGateways` names every mocked gateway, so each mock answers;
- `iat` and `exp` give it a minute's life from when it is sent;
- its signature is one of the right length, which nothing checks. A unit test has no key.

A test asserts on what the domain answers, never on a caller's IDs, which the platform sets.

## Requests

`get` and `delete` take a path. `post`, `put` and `patch` take a path and a body, sent as JSON. Each
returns the `Response` the domain's function would have answered with. The first request is a
cold start, and every request has 10 seconds before its
[deadline](/flex-platform/domains/lambda-handler/#the-deadline).

The domain's lines are written where its function writes them, to standard output, so a test shows
them.

## What reaches the function

The harness is its own entry. Nothing the SDK's index or the function imports imports it, so none
of it reaches the domain's function.

Running the same tests against the deployed domain, through the Frontdoor as test users, is
[planned](/flex-platform/start/platform/).
