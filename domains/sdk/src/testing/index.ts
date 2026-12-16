// The SDK's test harness, `@govuk-once/flex-domain-sdk/testing`: a domain's tests call its routes
// through a client with each gateway the domain declares answered by that gateway's mock. The
// client runs the whole of the domain in process, as its function would, or, with
// `FLEX_TEST_PIPELINE_API` set, sends to the deployed domain through the Frontdoor. Its own entry,
// which nothing in the index imports, so none of it reaches a domain's function.

import { CALLER_TOKEN_HEADER } from "@repo/platform-contract/headers";
import type { MockAnswers } from "@repo/platform-contract/mock-answers";

import { createApp } from "../runtime/app.ts";
import type {
  DomainConfig,
  DomainGateways,
  DomainRoutes,
  GatewayFactory,
} from "../types.ts";
import {
  type AnswerChoice,
  type AnsweringMocks,
  type AnswerLists,
  withAnswers,
} from "./answers.ts";
import { testCallerToken } from "./caller-token.ts";
import {
  type FetchAs,
  frontdoorFetch,
  integrationSettings,
} from "./integration.ts";
import { appFetch, type Verbs, verbs } from "./send.ts";

export type { AnswerChoice } from "./answers.ts";

/** The caller every request is from, unless the test names another with `as`. */
export const DEFAULT_CALLER = "default";

// Each caller is a new test user against the deployed domain, and the platform makes at most this
// many at once. In process too, so a suite that passes there can run there.
const MAX_CALLERS = 5;

// How long each request has, as a function's would.
const REMAINING_TIME_MS = 10_000;

/**
 * A mock for each gateway the domain declares, under the same name: a function from the gateway's
 * client package's `./mock`, such as `createMockUdpClient`, of the gateway the domain names there.
 */
export type GatewayMocks<Gateways extends DomainGateways> = {
  readonly [Name in keyof Gateways]: GatewayFactory &
    (() => ReturnType<Gateways[Name]>) & {
      readonly gatewayId: Gateways[Name]["gatewayId"];
      /** Every answer a test may choose from it, by operation. */
      readonly answers: AnswerLists;
    };
};

export interface TestClientOptions<
  Gateways extends DomainGateways,
  Mocks extends GatewayMocks<Gateways> = GatewayMocks<Gateways>,
> {
  /** Every gateway the domain declares, mocked, so no test reaches a deployed gateway. */
  readonly gateways: Mocks;
  /** Callers beside the default one, for a test that needs more than one: at most four. */
  readonly callers?: readonly string[];
}

// A domain that declares no gateway needs no options.
type OptionsArgument<
  Gateways extends DomainGateways,
  Mocks extends GatewayMocks<Gateways>,
> = [keyof Gateways] extends [never]
  ? [options?: Partial<TestClientOptions<Gateways, Mocks>>]
  : [options: TestClientOptions<Gateways, Mocks>];

/** `Mocks` are the client's own. Left out, it is any test client, whose mocks nothing is known of. */
export interface TestClient<
  Mocks extends AnsweringMocks = Record<never, never>,
> extends Verbs {
  /** The same client, sending as the caller of this name, which `callers` lists. */
  readonly as: (caller: string) => TestClient<Mocks>;
  /**
   * The same client, with these answers from the gateways' mocks in place of their fixtures' own:
   * `{ udp: { getIdentity: "NOT_FOUND" } }`. They add to any this client already chooses, and
   * replace one for the same operation. This client still answers as it did.
   */
  readonly answering: (answers: AnswerChoice<Mocks>) => TestClient<Mocks>;
}

// Each mock stands for the gateway the domain declares under its name, and no other.
function checkedMocks<Mocks extends DomainGateways>(
  declared: DomainGateways,
  mocks: Mocks,
): Mocks {
  const problems: string[] = [];

  for (const [name, factory] of Object.entries(declared)) {
    const mock = Object.hasOwn(mocks, name) ? mocks[name] : undefined;

    if (mock === undefined) {
      problems.push(`gateways[${JSON.stringify(name)}]: no mock given`);
    } else if (mock.gatewayId !== factory.gatewayId) {
      problems.push(
        `gateways[${JSON.stringify(name)}]: a mock of ${JSON.stringify(mock.gatewayId)}, not ${JSON.stringify(factory.gatewayId)}`,
      );
    }
  }

  for (const name of Object.keys(mocks)) {
    if (!Object.hasOwn(declared, name)) {
      problems.push(
        `gateways[${JSON.stringify(name)}]: the domain declares no gateway of this name`,
      );
    }
  }

  if (problems.length > 0) {
    throw new TypeError(
      `The test client's mocks are wrong:\n${problems.join("\n")}`,
    );
  }

  return mocks;
}

function checkedCallers(callers: readonly string[]): ReadonlySet<string> {
  const names = new Set([DEFAULT_CALLER]);

  for (const caller of callers) {
    if (caller.length === 0 || names.has(caller)) {
      throw new TypeError(
        `The test client's callers must be names, each once, and not ${JSON.stringify(DEFAULT_CALLER)}: ${JSON.stringify(caller)}`,
      );
    }
    names.add(caller);
  }
  if (names.size > MAX_CALLERS) {
    throw new TypeError(
      `The test client has at most ${String(MAX_CALLERS)} callers, ${JSON.stringify(DEFAULT_CALLER)} included`,
    );
  }

  return names;
}

/**
 * A client that sends requests to `domain`, each with a caller token as the Frontdoor sends one,
 * choosing every gateway's mock. The domain's handlers call those mocks, which answer from their
 * gateways' fixtures. With `FLEX_TEST_PIPELINE_API` set, as the platform's test action sets it, the
 * requests go to the deployed domain through the Frontdoor, each caller a new test user; otherwise
 * to the domain in this process.
 */
export async function createTestClient<
  Routes extends DomainRoutes,
  Gateways extends DomainGateways = Record<never, never>,
  Mocks extends GatewayMocks<Gateways> = GatewayMocks<Gateways>,
>(
  domain: DomainConfig<Routes, Gateways>,
  ...[options]: OptionsArgument<NoInfer<Gateways>, Mocks>
): Promise<TestClient<Mocks>> {
  const mocks = checkedMocks<GatewayMocks<DomainGateways>>(
    domain.gateways ?? {},
    options?.gateways ?? {},
  );
  const callers = checkedCallers(options?.callers ?? []);
  const mockGateways = Object.values(mocks).map(({ gatewayId }) => gatewayId);

  const settings = integrationSettings(process.env);
  const fetchAs =
    settings === undefined
      ? inProcess(domain, mocks, mockGateways)
      : await frontdoorFetch(
          settings,
          domain.name,
          callers,
          mockGateways,
          globalThis.fetch,
        );

  function clientFor(caller: string, answers: MockAnswers): TestClient<Mocks> {
    return {
      ...verbs(fetchAs(caller, answers)),
      as: (name) => {
        if (!callers.has(name)) {
          throw new TypeError(
            `The test client has no caller ${JSON.stringify(name)}. Name it in callers.`,
          );
        }

        return clientFor(name, answers);
      },
      answering: (choice) =>
        clientFor(caller, withAnswers(mocks, answers, choice)),
    };
  }

  return clientFor(DEFAULT_CALLER, {});
}

// The domain as its function runs it, with the mocks in its gateways' places. Its lines are
// written where the function's are, so a test shows them as the function would.
function inProcess(
  domain: DomainConfig,
  mocks: DomainGateways,
  mockGateways: readonly string[],
): FetchAs {
  const send = appFetch(
    createApp({ ...domain, gateways: mocks }),
    REMAINING_TIME_MS,
  );

  return (caller, mockAnswers) => (request) => {
    request.headers.set(
      CALLER_TOKEN_HEADER,
      testCallerToken({
        name: caller,
        domain: domain.name,
        mockGateways,
        mockAnswers,
      }),
    );
    return send(request);
  };
}
