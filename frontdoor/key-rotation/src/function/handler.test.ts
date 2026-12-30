import { traceIdFor } from "@repo/cloudfront-js-utils/trace-id-for";
import { afterEach, assert, describe, expect, it, vi } from "vitest";

import { POLICY } from "../../test/policy.ts";
import { MemoryPorts } from "../../test/ports.ts";
import { createHandler as createKindHandler } from "./handler.ts";
import type { RotationPorts } from "./rotation.ts";

const NOW = new Date("2026-11-06T12:00:00Z");

const CONTEXT = {
  awsRequestId: "lambda-request-1",
  functionVersion: "$LATEST",
};

// The run's own trace, made from Lambda's ID for it and the time the run started, which some tests
// move.
const IDS = {
  traceId: expect.stringMatching(
    new RegExp(
      `^1-[0-9a-f]{8}-${traceIdFor(CONTEXT.awsRequestId, 0).slice(11)}$`,
    ),
  ) as unknown,
  lambdaRequestId: CONTEXT.awsRequestId,
  functionVersion: CONTEXT.functionVersion,
};

const createHandler = (ports: RotationPorts, now: () => Date) => {
  const handler = createKindHandler(ports, POLICY, now);
  return (event: unknown) => handler(event, CONTEXT);
};

function captureLogs(): unknown[] {
  const lines: unknown[] = [];
  vi.spyOn(console, "log").mockImplementation((line: string) => {
    lines.push(JSON.parse(line));
  });
  return lines;
}

const telemetry = (level: string, event: string, details: unknown) => ({
  level,
  message: "telemetry",
  ...IDS,
  telemetry: { event, details },
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("createHandler", () => {
  it("runs rotation for the schedule's event, logging what it did by key ID alone", async () => {
    const lines = captureLogs();
    const ports = new MemoryPorts();
    await createHandler(ports, () => NOW)({});

    expect(lines).toContainEqual({
      level: "INFO",
      message: "telemetry",
      ...IDS,
      traceId: traceIdFor(CONTEXT.awsRequestId, NOW.getTime() / 1000),
      telemetry: {
        event: "key_generated",
        details: {
          keyId: "20261106T120000Z",
          activeFrom: NOW.getTime() / 1000,
        },
      },
    });
    const privateKey = ports.state.keys[0]?.privateKey;
    assert(privateKey !== undefined);
    expect(JSON.stringify(lines)).not.toContain(
      Buffer.from(privateKey).toString("base64"),
    );
    expect(JSON.stringify(lines)).not.toContain("private ");
  });

  it("revokes the key a person names, logs it, then runs rotation", async () => {
    const ports = new MemoryPorts();
    await createHandler(ports, () => NOW)({});
    const lines = captureLogs();
    const at = new Date("2026-11-06T13:00:00Z");
    await createHandler(ports, () => at)({ revoke: "20261106T120000Z" });

    expect(ports.publicKids()).toEqual(["20261106T130000Z"]);
    expect(lines).toEqual([
      telemetry("INFO", "key_revoked", { keyId: "20261106T120000Z" }),
      telemetry("INFO", "key_generated", {
        keyId: "20261106T130000Z",
        activeFrom: at.getTime() / 1000,
      }),
    ]);
  });

  it("has revoked the key, and logged it, when the rest of the run fails", async () => {
    const ports = new MemoryPorts();
    await createHandler(ports, () => NOW)({});
    const lines = captureLogs();
    ports.kmsDisabled = true;

    await expect(
      createHandler(
        ports,
        () => new Date("2026-11-06T13:00:00Z"),
      )({ revoke: "20261106T120000Z" }),
    ).rejects.toThrow("The KMS key is disabled");
    expect(ports.publicKids()).toEqual([]);
    expect(lines).toEqual([
      telemetry("INFO", "key_revoked", { keyId: "20261106T120000Z" }),
      telemetry("ERROR", "key_rotation_failed", {
        name: "DisabledException",
        frames: expect.any(Array) as unknown,
      }),
    ]);
  });

  it("answers a revocation run again as already revoked, and still runs rotation", async () => {
    const ports = new MemoryPorts();
    await createHandler(ports, () => NOW)({});
    const revokeAt = (at: string) =>
      createHandler(ports, () => new Date(at))({ revoke: "20261106T120000Z" });
    await revokeAt("2026-11-06T13:00:00Z");
    const lines = captureLogs();

    await revokeAt("2026-11-06T13:15:00Z");
    expect(lines).toEqual([
      telemetry("INFO", "key_already_revoked", { keyId: "20261106T120000Z" }),
      telemetry(
        "INFO",
        "key_generated",
        expect.objectContaining({ keyId: "20261106T131500Z" }),
      ),
    ]);
  });

  it("fails for a key ID rotation neither holds nor has revoked, changing nothing", async () => {
    const ports = new MemoryPorts();
    await createHandler(ports, () => NOW)({});
    const before = ports.state;
    const lines = captureLogs();

    await expect(
      createHandler(
        ports,
        () => new Date("2026-11-06T13:00:00Z"),
      )({ revoke: "20991231T000000Z" }),
    ).rejects.toThrow("The key to revoke is not one rotation holds");
    expect(ports.state).toBe(before);
    expect(lines).toEqual([
      telemetry("ERROR", "key_rotation_failed", expect.anything()),
    ]);
  });

  it("logs a key that fails its check by its ID, AWS's name for the error, and whether it was held", async () => {
    const ports = new MemoryPorts();
    await createHandler(ports, () => NOW)({});
    const lines = captureLogs();
    ports.undecryptable = "20261106T120000Z";

    await expect(
      createHandler(ports, () => new Date("2026-11-06T12:15:00Z"))({}),
    ).rejects.toThrow("failed its check");
    expect(lines).toEqual([
      {
        level: "ERROR",
        message: "telemetry",
        ...IDS,
        telemetry: {
          event: "key_check_failed",
          details: {
            keyId: "20261106T120000Z",
            reason: "InvalidCiphertextException",
            stored: true,
          },
        },
      },
    ]);
  });

  it.each<[string, unknown]>([
    ["a misspelt revoke", { Revoke: "20261106T120000Z" }],
    ["a field beside revoke", { revoke: "20261106T120000Z", force: true }],
    ["the event wrapped in another", { body: '{"revoke":"20261106T120000Z"}' }],
    ["text", "20261106T120000Z"],
    ["nothing", null],
  ])("refuses %s, changing nothing", async (_, event) => {
    const ports = new MemoryPorts();
    await createHandler(ports, () => NOW)({});
    const before = ports.state;
    const lines = captureLogs();

    await expect(
      createHandler(ports, () => new Date("2026-11-06T13:00:00Z"))(event),
    ).rejects.toThrow("The event m");
    expect(ports.state).toBe(before);
    expect(lines).toEqual([
      telemetry("ERROR", "key_rotation_failed", expect.anything()),
    ]);
  });

  it("refuses a revocation that names no key ID", async () => {
    const lines = captureLogs();
    await expect(
      createHandler(new MemoryPorts(), () => NOW)({ revoke: "../everything" }),
    ).rejects.toThrow("revoke must name a key ID");
    expect(lines).toContainEqual(
      expect.objectContaining({
        level: "ERROR",
        telemetry: expect.objectContaining({
          event: "key_rotation_failed",
        }) as unknown,
      }),
    );
  });
});
