import { traceIdFor } from "@repo/cloudfront-js-utils/trace-id-for";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { InvalidationPorts, KeysStreamEvent } from "./handler.ts";
import { createHandler } from "./handler.ts";

const NOW = new Date("2026-11-06T12:00:00Z");
const DISTRIBUTION = "E1EXAMPLE";

const CONTEXT = {
  awsRequestId: "lambda-request-1",
  functionVersion: "$LATEST",
};

// Key rotation made one key and pruned another, which changed the table's count of its changes
// too.
const EVENT: KeysStreamEvent = {
  Records: [
    { dynamodb: { Keys: { keyId: { S: "20261106T120000Z" } } } },
    { dynamodb: { Keys: { keyId: { S: "#version" } } } },
    { dynamodb: { Keys: { keyId: { S: "20261009T120000Z" } } } },
  ],
};

const KEY_IDS = ["20261009T120000Z", "20261106T120000Z"];

function captureLogs(): unknown[] {
  const lines: unknown[] = [];
  vi.spyOn(console, "log").mockImplementation((line: string) => {
    lines.push(JSON.parse(line));
  });
  return lines;
}

const telemetry = (level: string, event: string, details: object) => ({
  level,
  message: "telemetry",
  traceId: traceIdFor(CONTEXT.awsRequestId, NOW.getTime() / 1000),
  lambdaRequestId: CONTEXT.awsRequestId,
  functionVersion: CONTEXT.functionVersion,
  telemetry: {
    event,
    details: {
      durationMs: expect.any(Number) as unknown,
      keyIds: KEY_IDS,
      ...details,
    },
  },
});

function ports(overrides: Partial<InvalidationPorts> = {}) {
  const invalidations: { distributionId: string; reference: string }[] = [];
  const all: InvalidationPorts = {
    distributionId: () => Promise.resolve(DISTRIBUTION),
    invalidate: (distributionId, reference) => {
      invalidations.push({ distributionId, reference });
      return Promise.resolve("I1EXAMPLE");
    },
    ...overrides,
  };
  const handler = createHandler(all, () => NOW);

  return {
    handler: (event: KeysStreamEvent = EVENT) => handler(event, CONTEXT),
    invalidations,
  };
}

class AwsError extends Error {
  constructor(name: string, message: string) {
    super(message);
    this.name = name;
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("createHandler", () => {
  it("invalidates the key set on the distribution, with the time as its reference", async () => {
    const lines = captureLogs();
    const { handler, invalidations } = ports();

    await handler();

    expect(invalidations).toEqual([
      { distributionId: DISTRIBUTION, reference: "2026-11-06T12:00:00.000Z" },
    ]);
    expect(lines).toEqual([
      telemetry("INFO", "jwks_invalidated", { invalidation: "I1EXAMPLE" }),
    ]);
  });

  it("does nothing, and doesn't fail, while there is no distribution", async () => {
    const lines = captureLogs();
    const { handler, invalidations } = ports({
      distributionId: () => Promise.resolve(undefined),
    });

    await handler();

    expect(invalidations).toEqual([]);
    expect(lines).toEqual([
      telemetry("INFO", "jwks_invalidation_skipped", {
        reason: "no_distribution",
      }),
    ]);
  });

  it("fails when the distribution's ID can't be read, so the stream's records come again", async () => {
    const lines = captureLogs();
    const error = new AwsError("AccessDeniedException", "SYNTHETIC_MESSAGE");
    const { handler, invalidations } = ports({
      distributionId: () => Promise.reject(error),
    });

    await expect(handler()).rejects.toBe(error);

    expect(invalidations).toEqual([]);
    expect(lines).toEqual([
      telemetry("ERROR", "jwks_invalidation_failed", {
        reason: "AccessDeniedException",
        frames: expect.any(Array) as unknown,
      }),
    ]);
  });

  it("fails when CloudFront refuses the invalidation, by AWS's name for it and never its message", async () => {
    const lines = captureLogs();
    const error = new AwsError("AccessDenied", "SYNTHETIC_MESSAGE");
    const { handler } = ports({ invalidate: () => Promise.reject(error) });

    await expect(handler()).rejects.toBe(error);

    expect(lines).toEqual([
      telemetry("ERROR", "jwks_invalidation_failed", {
        reason: "AccessDenied",
        frames: expect.any(Array) as unknown,
      }),
    ]);
    expect(JSON.stringify(lines)).not.toContain("SYNTHETIC_MESSAGE");
  });

  it("names only what has a key ID's form among the keys the batch changed, once each", async () => {
    const lines = captureLogs();
    const { handler } = ports();

    await handler({
      Records: [
        { dynamodb: { Keys: { keyId: { S: "SYNTHETIC text" } } } },
        { dynamodb: { Keys: { keyId: { S: "20261106T120000Z" } } } },
        { dynamodb: { Keys: { keyId: { S: "20261106T120000Z" } } } },
        {},
      ],
    });

    expect(lines).toMatchObject([
      { telemetry: { details: { keyIds: ["20261106T120000Z"] } } },
    ]);
    expect(JSON.stringify(lines)).not.toContain("SYNTHETIC");
  });

  it("names no error whose name isn't AWS's kind", async () => {
    const lines = captureLogs();
    const { handler } = ports({
      invalidate: () =>
        Promise.reject(new AwsError("not a name", "SYNTHETIC_MESSAGE")),
    });

    await expect(handler()).rejects.toThrow();

    expect(lines).toMatchObject([
      { telemetry: { details: { reason: "unnamed_error" } } },
    ]);
  });
});
