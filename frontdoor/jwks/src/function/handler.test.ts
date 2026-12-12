import { traceIdFor } from "@repo/cloudfront-js-utils/trace-id-for";
import type { KeyTableItem } from "@repo/key-tables/item";
import { KeysRefused } from "@repo/key-tables/keys-refused";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  keyItem,
  revokedItem,
  rsaPublicKey,
  VERSION_ITEM,
} from "../../test/items.ts";
import type { JwksPorts, JwksRequest } from "./handler.ts";
import { createHandler } from "./handler.ts";

const NOW = new Date("2026-11-06T12:00:00Z");
const SECONDS = NOW.getTime() / 1000;
const DAY = 24 * 60 * 60;

const STOPPED = "20260801T120000Z";
const CURRENT = "20261030T120000Z";
const SCHEDULED = "20261030T121500Z";

const KEY = rsaPublicKey();

const CONTEXT = {
  awsRequestId: "lambda-request-1",
  functionVersion: "$LATEST",
};

const CLOUDFRONT_ID =
  "4TyzHTaYWb1GX1qTfsHhEqV6HUDd_BzoBZnwfnvQc_1oF26ClkoUSEQ==";

const IDS = {
  traceId: traceIdFor(CONTEXT.awsRequestId, SECONDS),
  frontdoorRequestId: CLOUDFRONT_ID,
  lambdaRequestId: CONTEXT.awsRequestId,
  functionVersion: CONTEXT.functionVersion,
};

const REQUEST: JwksRequest = { headers: { "x-amz-cf-id": CLOUDFRONT_ID } };

function handlerWith(ports: JwksPorts) {
  const handler = createHandler(ports, () => NOW);
  return (event: JwksRequest = REQUEST) => handler(event, CONTEXT);
}

const reading = (items: readonly KeyTableItem[]) =>
  handlerWith({ read: () => Promise.resolve(items) });

const failing = (error: Error) =>
  handlerWith({ read: () => Promise.reject(error) });

function captureLogs(): unknown[] {
  const lines: unknown[] = [];
  vi.spyOn(console, "log").mockImplementation((line: string) => {
    lines.push(JSON.parse(line));
  });
  return lines;
}

const UNAVAILABLE = {
  statusCode: 503,
  headers: { "content-type": "application/json", "cache-control": "no-store" },
  body: '{"message":"Service unavailable","type":"server_error"}',
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("createHandler", () => {
  it("answers with the current key as a JWK set, to be kept for an hour", async () => {
    const lines = captureLogs();
    const response = await reading([
      VERSION_ITEM,
      keyItem(STOPPED, rsaPublicKey(), SECONDS - 91 * DAY, SECONDS - DAY),
      revokedItem("20260802T120000Z", SECONDS - 60),
      keyItem(CURRENT, KEY, SECONDS - DAY, SECONDS + 89 * DAY),
      keyItem(SCHEDULED, rsaPublicKey(), SECONDS + 89 * DAY),
    ])();

    expect(response.statusCode).toBe(200);
    expect(response.headers).toEqual({
      "content-type": "application/json",
      "cache-control": "public, max-age=3600",
    });
    expect(JSON.parse(response.body)).toEqual({
      keys: [
        {
          ...KEY.export({ format: "jwk" }),
          kid: CURRENT,
          use: "enc",
          alg: "RSA-OAEP-256",
        },
      ],
    });
    expect(lines).toEqual([
      {
        level: "INFO",
        message: "telemetry",
        ...IDS,
        telemetry: {
          event: "jwks_served",
          details: { durationMs: expect.any(Number) as unknown },
        },
      },
    ]);
  });

  it.each([
    ["none", {}],
    [
      "one that isn't CloudFront's ID's form",
      { "x-amz-cf-id": "SYNTHETIC text" },
    ],
  ])("logs no request ID for a request that sends %s", async (_, headers) => {
    const lines = captureLogs();

    await reading([keyItem(CURRENT, KEY, SECONDS - DAY)])({ headers });

    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toHaveProperty("frontdoorRequestId");
    expect(lines[0]).toHaveProperty("traceId", IDS.traceId);
    expect(JSON.stringify(lines)).not.toContain("SYNTHETIC");
  });

  it("reads the table for every request, and nothing of the request but CloudFront's ID", async () => {
    const read = vi.fn(() =>
      Promise.resolve([keyItem(CURRENT, KEY, SECONDS - DAY)]),
    );
    const handler = handlerWith({ read });

    const first = await handler({ headers: {} });
    const second = await handler({
      headers: { "x-amz-cf-id": CLOUDFRONT_ID, "x-other": "ignored" },
    });

    expect(second).toEqual(first);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("answers a failed read with a 503 that says not to keep it, and logs AWS's name for the error alone", async () => {
    const lines = captureLogs();
    const error = Object.assign(
      new Error(
        "User: arn:aws:sts::123456789012:assumed-role/x is not authorized",
      ),
      { name: "AccessDeniedException" },
    );

    expect(await failing(error)()).toEqual(UNAVAILABLE);
    expect(lines).toEqual([
      {
        level: "ERROR",
        message: "telemetry",
        ...IDS,
        telemetry: {
          event: "jwks_read_failed",
          details: {
            durationMs: expect.any(Number) as unknown,
            reason: "AccessDeniedException",
            frames: expect.any(Array) as unknown,
          },
        },
      },
    ]);
    expect(JSON.stringify(lines)).not.toContain("not authorized");
  });

  it("logs an error whose name is not one of AWS's as unnamed", async () => {
    const lines = captureLogs();
    const error = Object.assign(new Error("x"), { name: "not a name" });

    expect(await failing(error)()).toEqual(UNAVAILABLE);
    expect(lines).toEqual([
      expect.objectContaining({
        telemetry: {
          event: "jwks_read_failed",
          details: {
            durationMs: expect.any(Number) as unknown,
            reason: "unnamed_error",
            frames: expect.any(Array) as unknown,
          },
        },
      }),
    ]);
  });

  it("answers a table that needs a second page as a failed read", async () => {
    const lines = captureLogs();

    expect(await failing(new KeysRefused("more_than_one_page"))()).toEqual(
      UNAVAILABLE,
    );
    expect(lines).toEqual([
      expect.objectContaining({
        telemetry: {
          event: "jwks_read_failed",
          details: {
            durationMs: expect.any(Number) as unknown,
            reason: "more_than_one_page",
          },
        },
      }),
    ]);
  });

  it("answers an item it can't read as a failed read, giving none of the keys beside it, and logging no key", async () => {
    const lines = captureLogs();
    const response = await reading([
      keyItem(CURRENT, KEY, SECONDS - DAY),
      { keyId: { S: STOPPED }, publicKey: { S: "not a key" } },
    ])();

    expect(response).toEqual(UNAVAILABLE);
    expect(lines).toEqual([
      expect.objectContaining({
        level: "ERROR",
        telemetry: {
          event: "jwks_read_failed",
          details: {
            durationMs: expect.any(Number) as unknown,
            reason: "item_not_a_key",
          },
        },
      }),
    ]);
    const { n } = KEY.export({ format: "jwk" });
    expect(JSON.stringify(lines)).not.toContain(n);
    expect(JSON.stringify(lines)).not.toContain("not a key");
  });

  // Never an empty set, which a caller could keep for an hour.
  it.each([
    ["an empty table, before rotation's first run", []],
    [
      "only a key that has stopped",
      [VERSION_ITEM, keyItem(STOPPED, KEY, SECONDS - 91 * DAY, SECONDS - DAY)],
    ],
    [
      "only a key that has not started",
      [VERSION_ITEM, keyItem(SCHEDULED, KEY, SECONDS + DAY)],
    ],
    [
      "only a revoked key's record",
      [VERSION_ITEM, revokedItem(CURRENT, SECONDS - 60)],
    ],
  ])("answers %s with the 503, never an empty set", async (_, items) => {
    const lines = captureLogs();

    expect(await reading(items)()).toEqual(UNAVAILABLE);
    expect(lines).toEqual([
      {
        level: "ERROR",
        message: "telemetry",
        ...IDS,
        telemetry: {
          event: "jwks_no_current_key",
          details: { durationMs: expect.any(Number) as unknown },
        },
      },
    ]);
  });
});
