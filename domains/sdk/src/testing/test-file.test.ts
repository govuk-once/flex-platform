import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  created,
  createdLater,
  createdUnseen,
} from "../../test/fixtures/client-helpers.ts";
import { domain } from "../../test/fixtures/harness.ts";
import type { GatewayTarget } from "./index.ts";
import { createTestClient } from "./index.ts";
import { nearestTestFile, testFileProblem } from "./test-file.ts";

const targets = (...entries: [string, GatewayTarget][]) => new Map(entries);

describe("nearestTestFile", () => {
  it("is the nearest file named as a test, passing over the helpers on the way", () => {
    expect(
      nearestTestFile([
        "/repo/node_modules/sdk/testing.js",
        "/repo/test/client.ts",
        "/repo/test/user.api.test.ts",
        "/repo/test/other.test.ts",
      ]),
    ).toBe("/repo/test/user.api.test.ts");
  });

  it("reads a file URL or a path with a query a runner added, as its file", () => {
    expect(nearestTestFile(["file:///repo/test/user.e2e.test.mjs"])).toBe(
      "file:///repo/test/user.e2e.test.mjs",
    );
    expect(nearestTestFile(["/repo/test/user.api.test.ts?v=1"])).toBe(
      "/repo/test/user.api.test.ts",
    );
  });

  it("is none where no file is named as a test", () => {
    expect(
      nearestTestFile(["/repo/scripts/seed.ts", "node:internal/timers"]),
    ).toBeUndefined();
  });
});

describe("testFileProblem", () => {
  const mocked = targets(["udp", "mocked"], ["dvla", "mocked"]);
  const mixed = targets(["udp", "deployed"], ["dvla", "mocked"]);

  it("lets an api test mock every gateway, and an e2e test call a deployed one", () => {
    expect(testFileProblem("/repo/user.api.test.ts", mocked)).toBeUndefined();
    expect(
      testFileProblem("/repo/user.api.test.ts", targets()),
    ).toBeUndefined();
    expect(testFileProblem("/repo/user.e2e.test.ts", mixed)).toBeUndefined();
  });

  it("tells an api test that calls a deployed gateway to mock it, or be an e2e test", () => {
    expect(testFileProblem("/repo/test/user.api.test.ts", mixed)).toBe(
      'user.api.test.ts is an api test, which runs in process too, so it mocks every gateway. Mock "udp", or name the file *.e2e.test.ts',
    );
  });

  it("tells an e2e test that calls no deployed gateway to call one, or be an api test", () => {
    expect(testFileProblem("file:///repo/test/user.e2e.test.ts", mocked)).toBe(
      'user.e2e.test.ts is an e2e test, which runs only against the deployed domain, so it calls at least one deployed gateway. Mark one "deployed", or name the file *.api.test.ts',
    );
  });

  it("names the file a test of either kind should have", () => {
    expect(testFileProblem("/repo/user.test.ts", mocked)).toBe(
      "user.test.ts creates a test client, so it is named *.api.test.ts, which runs in process and against the deployed domain",
    );
    expect(testFileProblem("/repo/user.test.ts", mixed)).toBe(
      "user.test.ts creates a test client that calls a deployed gateway, so it is named *.e2e.test.ts, which runs only against the deployed domain",
    );
  });
});

// This file is named as a test of neither kind, so every client it creates, through a helper or
// not, is refused as its own.
describe("createTestClient's test file", () => {
  const REFUSED =
    "test-file.test.ts creates a test client, so it is named *.api.test.ts";

  beforeEach(() => {
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("is the file that called it", async () => {
    await expect(
      createTestClient(domain, { gateways: "mocked" }),
    ).rejects.toThrow(REFUSED);
  });

  it("is the test file a helper was called from", async () => {
    await expect(created()).rejects.toThrow(REFUSED);
  });

  // V8 follows an await back to the caller that awaits it, as a test awaits its client, and no
  // further: a promise handed on for another module to await leaves the test file behind.
  it("is the test file that awaits a helper creating its client after an await", async () => {
    let refusal: unknown;
    try {
      await createdLater();
    } catch (error) {
      refusal = error;
    }

    expect(String(refusal)).toContain(REFUSED);
  });

  it("is the test file that imported a helper creating its client as it loads", async () => {
    const { created: atLoad } =
      await import("../../test/fixtures/client-at-load.ts");

    expect(await atLoad).toBeInstanceOf(TypeError);
    expect(String(await atLoad)).toContain(REFUSED);
  });

  it("is unchecked where no test file is on the call stack", async () => {
    await expect(createdUnseen()).resolves.toHaveProperty("get");
  });

  it("is read without leaving the stack's depth or its formatter changed", async () => {
    const limit = Error.stackTraceLimit;
    const formatter = Object.getOwnPropertyDescriptor(
      Error,
      "prepareStackTrace",
    );

    await expect(created()).rejects.toThrow(REFUSED);

    expect(Error.stackTraceLimit).toBe(limit);
    expect(Object.getOwnPropertyDescriptor(Error, "prepareStackTrace")).toEqual(
      formatter,
    );
  });
});
