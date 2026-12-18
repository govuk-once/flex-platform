import {
  afterEach,
  beforeEach,
  describe,
  expect,
  expectTypeOf,
  it,
  vi,
} from "vitest";

import {
  ANSWER,
  AUDIT,
  deployed,
  domain,
  gateway,
  STORE,
} from "../../test/fixtures/harness.ts";
import type { DomainConfig } from "../types.ts";
import {
  createTestClient,
  type TestClient,
  type TestGateways,
} from "./index.ts";

describe("createTestClient, mocking every gateway", () => {
  // The domain's lines go where the function's do, and a test's output is not this test's subject.
  beforeEach(() => {
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("sends each request as the default caller, choosing every gateway's mock", async () => {
    const client = await createTestClient(domain, { gateways: "mocked" });

    const response = await client.get("/v1/me");

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      pairwiseId: "default",
      mockGateways: ["store", "audit"],
    });
  });

  it("takes whether each gateway is mocked by name, as the domain names it", async () => {
    const client = await createTestClient(domain, {
      gateways: { store: "mocked", audit: "mocked" },
    });

    expect(await (await client.get("/v1/me")).json()).toMatchObject({
      mockGateways: ["store", "audit"],
    });
  });

  it("answers a call route from the gateway's mock, as it answers a handler's", async () => {
    const client = await createTestClient(
      {
        ...domain,
        routes: {
          "GET /v1/me": { call: "store.whoAmI", responses: { 200: ANSWER } },
        },
      },
      { gateways: "mocked" },
    );

    const response = await client.get("/v1/me");

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      pairwiseId: "default",
      mockGateways: ["store", "audit"],
    });
  });

  it("sends as another caller it was given, by name", async () => {
    const client = await createTestClient(domain, {
      gateways: "mocked",
      callers: ["bob"],
    });

    const response = await client.as("bob").get("/v1/me");

    expect(await response.json()).toMatchObject({ pairwiseId: "bob" });
    expect(
      await (await client.as("default").get("/v1/me")).json(),
    ).toMatchObject({ pairwiseId: "default" });
  });

  it("refuses a caller it wasn't given, and a list that names one twice or the default", async () => {
    const client = await createTestClient(domain, { gateways: "mocked" });

    expect(() => client.as("bob")).toThrow(/no caller "bob"/);
    await expect(
      createTestClient(domain, { gateways: "mocked", callers: ["bob", "bob"] }),
    ).rejects.toThrow(/"bob"/);
    await expect(
      createTestClient(domain, { gateways: "mocked", callers: ["default"] }),
    ).rejects.toThrow(/"default"/);
  });

  it("has at most five callers, the default included", async () => {
    await expect(
      createTestClient(domain, {
        gateways: "mocked",
        callers: ["b", "c", "d", "e"],
      }),
    ).resolves.toBeDefined();
    await expect(
      createTestClient(domain, {
        gateways: "mocked",
        callers: ["b", "c", "d", "e", "f"],
      }),
    ).rejects.toThrow("at most 5 callers");
  });

  describe("answering", () => {
    const answersSeen = async (client: TestClient) => {
      const body: unknown = await (await client.get("/v1/me")).json();
      return ANSWER.parse(body).mockAnswers;
    };

    it("chooses answers by gateway and operation, for the client it gives alone", async () => {
      const client = await createTestClient(domain, { gateways: "mocked" });

      const chosen = client.answering({ store: { whoAmI: "mock-nobody" } });

      expect(await answersSeen(chosen)).toEqual({
        store: { whoAmI: "mock-nobody" },
      });
      expect(await answersSeen(client)).toBeUndefined();
    });

    it("adds to the answers chosen before, and replaces one for the same operation", async () => {
      const client = await createTestClient(domain, { gateways: "mocked" });

      const chosen = client
        .answering({ store: { whoAmI: "NOT_FOUND", whoIs: "NOT_FOUND" } })
        .answering({
          store: { whoAmI: "UPSTREAM_ERROR" },
          audit: { whoAmI: "NOT_FOUND" },
        });

      expect(await answersSeen(chosen)).toEqual({
        store: { whoAmI: "UPSTREAM_ERROR", whoIs: "NOT_FOUND" },
        audit: { whoAmI: "NOT_FOUND" },
      });
    });

    it("names a gateway as the domain does, and sends its id", async () => {
      const renamed: DomainConfig<
        DomainConfig["routes"],
        { store: typeof AUDIT.create }
      > = { ...domain, gateways: { store: AUDIT.create } };
      const client = await createTestClient(renamed, { gateways: "mocked" });

      expect(
        await answersSeen(client.answering({ store: { whoAmI: "NOT_FOUND" } })),
      ).toEqual({ audit: { whoAmI: "NOT_FOUND" } });
    });

    it("keeps the caller, and the answers for another caller", async () => {
      const client = await createTestClient(domain, {
        gateways: "mocked",
        callers: ["bob"],
      });
      const expected = {
        pairwiseId: "bob",
        mockAnswers: { store: { whoAmI: "NOT_FOUND" } },
      };
      const choice = { store: { whoAmI: "NOT_FOUND" } } as const;

      for (const bob of [
        client.as("bob").answering(choice),
        client.answering(choice).as("bob"),
      ]) {
        expect(await (await bob.get("/v1/me")).json()).toMatchObject(expected);
      }
    });

    it("refuses what the mocks don't have, with every problem", async () => {
      const client = await createTestClient(domain, { gateways: "mocked" });

      expect(() =>
        client.answering({
          store: { whoAmI: "mock-other", toString: "NOT_FOUND" },
          other: { whoAmI: "NOT_FOUND" },
        } as never),
      ).toThrow(
        [
          "The test client's answers are wrong:",
          '"store": "whoAmI" can\'t answer "mock-other", only NOT_FOUND, UPSTREAM_ERROR, mock-nobody',
          '"store": "toString" is not one of the gateway\'s operations',
          '"other": the domain declares no gateway of this name',
        ].join("\n"),
      );
    });

    it("is typed by what each mock has", async () => {
      const client = await createTestClient(domain, { gateways: "mocked" });

      expect(() =>
        // @ts-expect-error the operation has no such answer
        client.answering({ store: { whoIs: "mock-nobody" } }),
      ).toThrow("can't answer");
      expect(() =>
        // @ts-expect-error the gateway has no such operation
        client.answering({ store: { whoElse: "NOT_FOUND" } }),
      ).toThrow("not one of the gateway's operations");
      expect(() =>
        // @ts-expect-error the domain declares no such gateway
        client.answering({ other: { whoAmI: "NOT_FOUND" } }),
      ).toThrow("no gateway of this name");
    });

    it("refuses more answers than the Frontdoor takes, in process too", async () => {
      const operations = Array.from(
        { length: 60 },
        (_, at) => `operation${String(at)}`,
      );
      const { create } = gateway("store");
      const many = Object.assign(() => create(), {
        gatewayId: "store",
        mock: async () =>
          Object.assign(await create.mock(), {
            answers: Object.fromEntries(
              operations.map((name) => [name, ["NOT_FOUND"]]),
            ),
          }),
      });
      const client = await createTestClient(
        { ...domain, gateways: { store: many } },
        { gateways: "mocked" },
      );

      expect(() =>
        client.answering({
          store: Object.fromEntries(
            operations.map((name) => [name, "NOT_FOUND"]),
          ),
        }),
      ).toThrow("more answers than one request can choose");
    });
  });

  it("refuses gateways that aren't each of the domain's, mocked or deployed, with every problem", async () => {
    const refused = (gateways: unknown) =>
      expect(createTestClient(domain, { gateways } as never)).rejects;

    await refused(undefined).toThrow(
      'gateways: say whether the domain\'s gateways are "mocked" or "deployed", all of them or each by name',
    );
    await refused("mock").toThrow(
      'gateways: "mock", not "mocked" or "deployed"',
    );
    await refused(["mocked"]).toThrow(
      'gateways: an array, not "mocked" or "deployed", or an object naming each gateway',
    );
    await refused({ store: "mocked", audit: 1, other: "mocked" }).toThrow(
      [
        "The test client's gateways are wrong:",
        'gateways["audit"]: number, not "mocked" or "deployed"',
        'gateways["other"]: the domain declares no gateway of this name',
      ].join("\n"),
    );
    await refused({ store: "mocked" }).toThrow(
      'gateways["audit"]: not given, so say whether it is "mocked" or "deployed"',
    );
  });

  it("refuses to mock a gateway whose factory carries no mock", async () => {
    const older = Object.assign(() => STORE.create(), { gatewayId: "store" });

    await expect(
      createTestClient(
        // @ts-expect-error a factory from an older client package carries no mock
        { ...domain, gateways: { store: older } },
        { gateways: "mocked" },
      ),
    ).rejects.toThrow(
      'gateways["store"]: its factory carries no mock, so its client package is older than this harness',
    );
  });

  it("needs no options for a domain that calls no gateway, and has no answers to choose", async () => {
    const handler = vi.fn(() => ({ status: 204 }));
    const client = await createTestClient({
      name: "domain-b",
      routes: { "GET /v1/ping": { handler, responses: { 204: null } } },
    });

    expect((await client.get("/v1/ping")).status).toBe(204);
    expect(client).not.toHaveProperty("answering");
    expectTypeOf(client).not.toHaveProperty("answering");
  });

  describe("against the deployed domain", () => {
    it("sends through the Frontdoor, choosing every mocked gateway's mock", async () => {
      const sent = deployed();

      const client = await createTestClient(domain, { gateways: "mocked" });
      const response = await client
        .answering({ store: { whoAmI: "NOT_FOUND" } })
        .get("/v1/me");

      expect(response.status).toBe(204);
      expect(sent()).toEqual({
        url: "https://app.example.test/app/domain-a/v1/me",
        mockGateways: "store;whoAmI=NOT_FOUND,audit",
      });
    });
  });

  it("is typed so every gateway the domain declares is mocked or deployed, by its name", async () => {
    // @ts-expect-error a domain that calls gateways says how each is reached
    await expect(createTestClient(domain)).rejects.toThrow("say whether");
    await expect(
      // @ts-expect-error every gateway the domain declares is named
      createTestClient(domain, { gateways: { store: "mocked" } }),
    ).rejects.toThrow("not given");
    await expect(
      createTestClient(domain, {
        // @ts-expect-error only the domain's gateways are named
        gateways: { store: "mocked", audit: "mocked", other: "mocked" },
      }),
    ).rejects.toThrow("no gateway of this name");
    await expect(
      createTestClient(domain, {
        // @ts-expect-error each is mocked or deployed
        gateways: { store: "mock", audit: "mocked" },
      }),
    ).rejects.toThrow('not "mocked" or "deployed"');
  });

  it("types the choice for a helper to take, from the domain", () => {
    expectTypeOf<TestGateways<typeof domain>>().toEqualTypeOf<
      | "mocked"
      | "deployed"
      | {
          readonly store: "mocked" | "deployed";
          readonly audit: "mocked" | "deployed";
        }
    >();
  });

  it("tells an api test that calls a deployed gateway to mock it, or be an e2e test", async () => {
    await expect(
      createTestClient(domain, {
        gateways: { store: "mocked", audit: "deployed" },
      }),
    ).rejects.toThrow(
      'client.api.test.ts is an api test, which runs in process too, so it mocks every gateway. Mock "audit", or name the file *.e2e.test.ts',
    );
  });
});
