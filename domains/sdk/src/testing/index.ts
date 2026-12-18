// The SDK's test harness, `@govuk-once/flex-domain-sdk/testing`: a domain's tests call its routes
// through a client, and say whether each gateway the domain declares answers through its mock or as
// the deployed gateway. The client runs the whole of the domain in process, as its function would,
// or, once the platform's test action sets `FLEX_TEST_PIPELINE_API`, sends to the deployed domain
// through the Frontdoor. Its own entry, which nothing in the index imports, so none of it reaches a
// domain's function.

import { CALLER_TOKEN_HEADER } from "@repo/platform-contract/headers";
import type { MockAnswers } from "@repo/platform-contract/mock-answers";
import { callerFiles } from "@repo/utils/caller-files";
import { isRecord } from "@repo/utils/is-record";
import { ownValue } from "@repo/utils/own-value";

import { createApp } from "../runtime/app.ts";
import type {
  DomainConfig,
  DomainGateways,
  DomainRoutes,
  GatewayMock,
} from "../types.ts";
import {
  type AnswerChoice,
  type AnsweringMocks,
  withAnswers,
} from "./answers.ts";
import { testCallerToken } from "./caller-token.ts";
import {
  type FetchAs,
  frontdoorFetch,
  integrationSettings,
} from "./integration.ts";
import { appFetch, type Verbs, verbs } from "./send.ts";
import { nearestTestFile, testFileProblem } from "./test-file.ts";

export type { AnswerChoice } from "./answers.ts";

/** The caller every request is from, unless the test names another with `as`. */
export const DEFAULT_CALLER = "default";

// Each caller is a new test user against the deployed domain, and the platform makes at most this
// many at once. In process too, so a suite that passes there can run there.
const MAX_CALLERS = 5;

// How long each request has, as a function's would.
const REMAINING_TIME_MS = 10_000;

/**
 * How a test client reaches a gateway: `"mocked"`, through the gateway's mock, which answers from
 * its fixtures in process and against the deployed domain alike; or `"deployed"`, the deployed
 * gateway itself, which only a client sending to the deployed domain can reach.
 */
export type GatewayTarget = "mocked" | "deployed";

const TARGETS: readonly unknown[] = [
  "mocked",
  "deployed",
] satisfies readonly GatewayTarget[];

type GatewayChoice<Gateways> =
  GatewayTarget | { readonly [Name in keyof Gateways]: GatewayTarget };

type GatewaysOf<Domain> = Domain extends { readonly gateways?: infer Gateways }
  ? NonNullable<Gateways>
  : never;

/**
 * What `gateways` takes for a domain, such as `TestGateways<typeof domain>`: one target for every
 * gateway the domain declares, or one for each, by the name the domain gives it.
 */
export type TestGateways<Domain> = GatewayChoice<GatewaysOf<Domain>>;

// An object names every gateway the domain declares, and no other.
type ExactChoice<Gateways, Choice> = Choice extends string
  ? GatewayTarget
  : GatewayChoice<Gateways> & {
      readonly [Name in Exclude<keyof Choice, keyof Gateways>]: never;
    };

export interface TestClientOptions<Gateways, Choice = GatewayChoice<Gateways>> {
  /**
   * Whether each gateway the domain declares is `"mocked"` or `"deployed"`: one for all of them,
   * or one for each, by the name the domain gives it. There is no default.
   */
  readonly gateways: Choice & ExactChoice<Gateways, Choice>;
  /** Callers beside the default one, for a test that needs more than one: at most four. */
  readonly callers?: readonly string[];
}

// A domain that declares no gateway needs no options.
type OptionsArgument<Gateways, Choice> = [keyof Gateways] extends [never]
  ? [
      options?: {
        readonly gateways?: GatewayTarget;
        readonly callers?: readonly string[];
      },
    ]
  : [options: TestClientOptions<Gateways, Choice>];

// The names of the gateways `Choice` mocks.
type MockedNames<Gateways, Choice> = Choice extends "mocked"
  ? keyof Gateways
  : Choice extends "deployed"
    ? never
    : {
        [Name in keyof Gateways]: Name extends keyof Choice
          ? Choice[Name] extends "mocked"
            ? Name
            : never
          : never;
      }[keyof Gateways];

// Each mocked gateway's mock, by the name the domain gives it, as its factory loads it.
type MocksOf<Gateways extends DomainGateways, Names extends keyof Gateways> = {
  readonly [Name in Names]: Awaited<ReturnType<Gateways[Name]["mock"]>>;
};

/**
 * A client sending to the domain as one of its callers. `Mocks` are its gateways' mocks: with
 * none, it has no `answering`. Left out, it is any test client, whose mocks nothing is known of.
 */
export type TestClient<Mocks extends AnsweringMocks = Record<never, never>> =
  Verbs & {
    /** The same client, sending as the caller of this name, which `callers` lists. */
    readonly as: (caller: string) => TestClient<Mocks>;
  } & ([keyof Mocks] extends [never]
      ? unknown
      : {
          /**
           * The same client, with these answers from the gateways' mocks in place of their
           * fixtures' own: `{ udp: { getIdentity: "NOT_FOUND" } }`. They add to any this client
           * already chooses, and replace one for the same operation. This client still answers as
           * it did.
           */
          readonly answering: (
            answers: AnswerChoice<Mocks>,
          ) => TestClient<Mocks>;
        });

// A value the test gave, as a message shows it: a string as written, and anything else by its kind.
function shown(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (value === null) return "null";
  return Array.isArray(value) ? "an array" : typeof value;
}

const EITHER = `"mocked" or "deployed"`;

const isTarget = (value: unknown): value is GatewayTarget =>
  TARGETS.includes(value);

const at = (name: string) => `gateways[${JSON.stringify(name)}]`;

interface ReadTargets {
  readonly targets: ReadonlyMap<string, GatewayTarget>;
  readonly problems: readonly string[];
}

// Each gateway the domain declares, and whether the test mocks it. Refuses a choice that leaves one
// out, names one the domain doesn't declare, isn't a target, or mocks a gateway whose factory
// carries no mock, with every problem.
function checkedTargets(
  declared: DomainGateways,
  gateways: unknown,
): ReadonlyMap<string, GatewayTarget> {
  const { targets, problems } = readTargets(declared, gateways);
  const all = [...problems, ...missingMocks(declared, targets)];

  if (all.length > 0) {
    throw new TypeError(
      `The test client's gateways are wrong:\n${all.join("\n")}`,
    );
  }

  return targets;
}

// The targets `gateways` gives, in whichever form the test wrote them.
function readTargets(declared: DomainGateways, gateways: unknown): ReadTargets {
  const names = Object.keys(declared);

  if (gateways === undefined) {
    return {
      targets: new Map(),
      problems:
        names.length === 0
          ? []
          : [
              `gateways: say whether the domain's gateways are ${EITHER}, all of them or each by name`,
            ],
    };
  }
  if (typeof gateways === "string") {
    return isTarget(gateways)
      ? {
          targets: new Map(names.map((name) => [name, gateways])),
          problems: [],
        }
      : {
          targets: new Map(),
          problems: [`gateways: ${shown(gateways)}, not ${EITHER}`],
        };
  }
  if (isRecord(gateways)) return targetsByName(declared, gateways);

  return {
    targets: new Map(),
    problems: [
      `gateways: ${shown(gateways)}, not ${EITHER}, or an object naming each gateway`,
    ],
  };
}

// The target of each gateway the domain declares, by its name, and any name it doesn't declare.
function targetsByName(
  declared: DomainGateways,
  gateways: Readonly<Record<string, unknown>>,
): ReadTargets {
  const targets = new Map<string, GatewayTarget>();
  const problems: string[] = [];

  for (const name of Object.keys(declared)) {
    const target = ownValue(gateways, name);

    if (target === undefined) {
      problems.push(`${at(name)}: not given, so say whether it is ${EITHER}`);
    } else if (isTarget(target)) {
      targets.set(name, target);
    } else {
      problems.push(`${at(name)}: ${shown(target)}, not ${EITHER}`);
    }
  }
  for (const name of Object.keys(gateways)) {
    if (!Object.hasOwn(declared, name)) {
      problems.push(`${at(name)}: the domain declares no gateway of this name`);
    }
  }

  return { targets, problems };
}

// Each gateway the test mocks whose factory carries no mock to load.
function missingMocks(
  declared: DomainGateways,
  targets: ReadonlyMap<string, GatewayTarget>,
): string[] {
  return [...targets].flatMap(([name, target]) =>
    target === "mocked" && typeof declared[name]?.mock !== "function"
      ? [
          `${at(name)}: its factory carries no mock, so its client package is older than this harness`,
        ]
      : [],
  );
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

// The mock of each gateway the test mocks, loaded through the gateway's factory.
async function loadedMocks(
  declared: DomainGateways,
  targets: ReadonlyMap<string, GatewayTarget>,
): Promise<Readonly<Record<string, GatewayMock>>> {
  const mocked = [...targets].flatMap(([name, target]) => {
    const factory = declared[name];
    return target === "mocked" && factory !== undefined
      ? [[name, factory] as const]
      : [];
  });

  return Object.fromEntries(
    await Promise.all(
      mocked.map(async ([name, factory]): Promise<[string, GatewayMock]> => [
        name,
        await factory.mock(),
      ]),
    ),
  );
}

/**
 * A client that sends requests to `domain`, each with a caller token as the Frontdoor sends one.
 * `gateways` says whether each gateway the domain declares answers through its mock, from its
 * fixtures, or as the deployed gateway. With `FLEX_TEST_PIPELINE_API` set, as the platform's test
 * action sets it, the requests go to the deployed domain through the Frontdoor, each caller a new
 * test user; otherwise to the domain in this process, where every gateway must be mocked.
 *
 * Created in an `*.api.test.*` file, it mocks every gateway; in an `*.e2e.test.*` file, it calls at
 * least one deployed gateway. Any other test file is refused. The file is the nearest one on the
 * call stack named as a test, so a helper may create it.
 */
export async function createTestClient<
  Routes extends DomainRoutes,
  Gateways extends DomainGateways = Record<never, never>,
  const Choice extends GatewayChoice<Gateways> = never,
>(
  domain: DomainConfig<Routes, Gateways>,
  ...[options]: OptionsArgument<NoInfer<Gateways>, Choice>
): Promise<TestClient<MocksOf<Gateways, MockedNames<Gateways, Choice>>>> {
  // Read first, while the test file that called in is still on the stack.
  const testFile = nearestTestFile(callerFiles());
  const declared: DomainGateways = domain.gateways ?? {};
  const targets = checkedTargets(declared, options?.gateways);
  const callers = checkedCallers(options?.callers ?? []);

  // Before the target: an api test that calls a deployed gateway is told to rename or mock it.
  const misnamed =
    testFile === undefined ? undefined : testFileProblem(testFile, targets);
  if (misnamed !== undefined) throw new TypeError(misnamed);

  const settings = integrationSettings(process.env);
  const deployed = [...targets]
    .filter(([, target]) => target === "deployed")
    .map(([name]) => JSON.stringify(name));
  if (settings === undefined && deployed.length > 0) {
    throw new TypeError(
      `The test client calls the deployed gateways ${deployed.join(", ")}, so it runs only against the deployed domain, through the platform's test action`,
    );
  }

  const mocks = await loadedMocks(declared, targets);
  const mockGateways = Object.values(mocks).map(({ gatewayId }) => gatewayId);
  const deployedNames = new Set(
    [...targets].flatMap(([name, target]) =>
      target === "deployed" ? [name] : [],
    ),
  );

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

  // The types give `answering` only to a client with mocks, and so does the client itself.
  function clientFor(caller: string, answers: MockAnswers): object {
    return {
      ...verbs(fetchAs(caller, answers)),
      as: (name: string) => {
        if (!callers.has(name)) {
          throw new TypeError(
            `The test client has no caller ${JSON.stringify(name)}. Name it in callers.`,
          );
        }

        return clientFor(name, answers);
      },
      ...(mockGateways.length === 0
        ? {}
        : {
            answering: (choice: Parameters<typeof withAnswers>[2]) =>
              clientFor(
                caller,
                withAnswers(mocks, answers, choice, deployedNames),
              ),
          }),
    };
  }

  return clientFor(DEFAULT_CALLER, {}) as TestClient<
    MocksOf<Gateways, MockedNames<Gateways, Choice>>
  >;
}

// The domain as its function runs it, with the mocks in its gateways' places. Its lines are
// written where the function's are, so a test shows them as the function would.
function inProcess(
  domain: DomainConfig,
  mocks: Readonly<Record<string, GatewayMock>>,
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
