// The SDK's test harness, `@govuk-once/flex-domain-sdk/testing`: a domain's tests call its routes
// through a client that runs the whole of the domain in process, as its function would, with each
// gateway the domain declares answered by that gateway's mock. Its own entry, which nothing in the
// index imports, so none of it reaches a domain's function.

import { CALLER_TOKEN_HEADER } from "../http.ts";
import { createApp } from "../runtime/app.ts";
import type {
  DomainConfig,
  DomainGateways,
  DomainRoutes,
  GatewayFactory,
} from "../types.ts";
import { testCallerToken } from "./caller-token.ts";
import { appFetch, type Verbs, verbs } from "./send.ts";

/** The caller every request is from, unless the test names another with `as`. */
export const DEFAULT_CALLER = "default";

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
    };
};

export interface TestClientOptions<Gateways extends DomainGateways> {
  /** Every gateway the domain declares, mocked, so no test reaches a deployed gateway. */
  readonly gateways: GatewayMocks<Gateways>;
  /** Callers beside the default one, for a test that needs more than one. */
  readonly callers?: readonly string[];
}

// A domain that declares no gateway needs no options.
type OptionsArgument<Gateways extends DomainGateways> = [
  keyof Gateways,
] extends [never]
  ? [options?: Partial<TestClientOptions<Gateways>>]
  : [options: TestClientOptions<Gateways>];

export interface TestClient extends Verbs {
  /** The same client, sending as the caller of this name, which `callers` lists. */
  readonly as: (caller: string) => TestClient;
}

// Each mock stands for the gateway the domain declares under its name, and no other.
function checkedMocks(
  declared: DomainGateways,
  mocks: DomainGateways,
): DomainGateways {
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

  return names;
}

/**
 * A client that sends requests to `domain` in this process, each with a caller token as the
 * Frontdoor sends one, choosing every gateway's mock. The domain's handlers call those mocks, which
 * answer from their gateways' fixtures.
 */
export function createTestClient<
  Routes extends DomainRoutes,
  Gateways extends DomainGateways = Record<never, never>,
>(
  domain: DomainConfig<Routes, Gateways>,
  ...[options]: OptionsArgument<NoInfer<Gateways>>
): Promise<TestClient> {
  // A promise, as integration mode's will be, so a test awaits it whichever mode it runs in, and a
  // test client that can't be made rejects.
  return Promise.resolve().then(() => inProcess(domain, options ?? {}));
}

function inProcess(
  domain: DomainConfig,
  options: Partial<TestClientOptions<DomainGateways>>,
): TestClient {
  const mocks = checkedMocks(domain.gateways ?? {}, options.gateways ?? {});
  const callers = checkedCallers(options.callers ?? []);

  const mockGateways = Object.values(mocks).map(({ gatewayId }) => gatewayId);

  // The domain as its function runs it, with the mocks in its gateways' places. Its lines are
  // written where the function's are, so a test shows them as the function would.
  const send = appFetch(
    createApp({ ...domain, gateways: mocks }),
    REMAINING_TIME_MS,
  );

  function clientFor(caller: string): TestClient {
    return {
      ...verbs((request) => {
        request.headers.set(
          CALLER_TOKEN_HEADER,
          testCallerToken({ name: caller, domain: domain.name, mockGateways }),
        );
        return send(request);
      }),
      as: (name) => {
        if (!callers.has(name)) {
          throw new TypeError(
            `The test client has no caller ${JSON.stringify(name)}. Name it in callers.`,
          );
        }

        return clientFor(name);
      },
    };
  }

  return clientFor(DEFAULT_CALLER);
}
