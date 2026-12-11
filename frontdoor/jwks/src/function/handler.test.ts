import { afterEach, describe, expect, it, vi } from "vitest";

import {
  keyItem,
  revokedItem,
  rsaPublicKey,
  VERSION_ITEM,
} from "../../test/items.ts";
import type { JwksPorts } from "./handler.ts";
import { createHandler } from "./handler.ts";
import type { KeyItem } from "./keys.ts";
import { KeysRefused } from "./keys.ts";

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

const LAMBDA_FIELDS = {
  lambdaRequestId: CONTEXT.awsRequestId,
  functionVersion: CONTEXT.functionVersion,
};

function handlerWith(ports: JwksPorts) {
  const handler = createHandler(ports, () => NOW);
  return (event: unknown = {}) => handler(event, CONTEXT);
}

const reading = (items: readonly KeyItem[]) =>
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
    expect(lines).toEqual([]);
  });

  it("reads the table for every request, and nothing of the request", async () => {
    const read = vi.fn(() =>
      Promise.resolve([keyItem(CURRENT, KEY, SECONDS - DAY)]),
    );
    const handler = handlerWith({ read });

    const first = await handler({ rawPath: "/.well-known/jwks.json" });
    const second = await handler({ rawPath: "/anything", body: "ignored" });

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
        ...LAMBDA_FIELDS,
        telemetry: {
          event: "jwks_read_failed",
          details: {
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
          details: { reason: "more_than_one_page" },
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
          details: { reason: "item_not_a_key" },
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
        ...LAMBDA_FIELDS,
        telemetry: { event: "jwks_no_current_key", details: {} },
      },
    ]);
  });
});
