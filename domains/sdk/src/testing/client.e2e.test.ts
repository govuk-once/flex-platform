import {
  afterEach,
  beforeEach,
  describe,
  expect,
  expectTypeOf,
  it,
  vi,
} from "vitest";

import { AUDIT, deployed, domain, STORE } from "../../test/fixtures/harness.ts";
import { createTestClient } from "./index.ts";

describe("createTestClient, calling a deployed gateway", () => {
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

  it("refuses a deployed gateway in process, which only the deployed domain can reach", async () => {
    await expect(
      createTestClient(domain, { gateways: "deployed" }),
    ).rejects.toThrow(
      'The test client calls the deployed gateways "store", "audit", so it runs only against the deployed domain, through the platform\'s test action',
    );
    await expect(
      createTestClient(domain, {
        gateways: { store: "mocked", audit: "deployed" },
      }),
    ).rejects.toThrow('the deployed gateways "audit", so');
    expect(STORE.mock).not.toHaveBeenCalled();
  });

  describe("against the deployed domain", () => {
    it("chooses only the mocked gateways' mocks, and loads no other", async () => {
      const sent = deployed();

      const client = await createTestClient(domain, {
        gateways: { store: "deployed", audit: "mocked" },
      });
      await client.answering({ audit: { whoAmI: "NOT_FOUND" } }).get("/v1/me");

      expect(sent().mockGateways).toBe("audit;whoAmI=NOT_FOUND");
      expect(STORE.mock).not.toHaveBeenCalled();
      expect(AUDIT.mock).toHaveBeenCalledOnce();
    });

    it("chooses no mock when every gateway is deployed, and has no answers to choose", async () => {
      const sent = deployed();

      const client = await createTestClient(domain, { gateways: "deployed" });
      await client.get("/v1/me");

      expect(sent().mockGateways).toBeNull();
      expect(client).not.toHaveProperty("answering");
      expect(client.as("default")).not.toHaveProperty("answering");
    });
  });

  it("is typed so a client chooses answers only from the gateways it mocks", async () => {
    deployed();

    const mixed = await createTestClient(domain, {
      gateways: { store: "deployed", audit: "mocked" },
    });
    const allDeployed = await createTestClient(domain, {
      gateways: "deployed",
    });

    expectTypeOf<Parameters<typeof mixed.answering>[0]>().toHaveProperty(
      "audit",
    );
    expectTypeOf<Parameters<typeof mixed.answering>[0]>().not.toHaveProperty(
      "store",
    );
    expectTypeOf(allDeployed).not.toHaveProperty("answering");
    expect(() =>
      // @ts-expect-error the store is deployed, and has no mock to answer
      mixed.answering({ store: { whoAmI: "NOT_FOUND" } }),
    ).toThrow('"store": deployed, so it has no mock to choose an answer from');
  });
});
