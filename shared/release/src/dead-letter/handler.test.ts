import { traceIdFor } from "@repo/cloudfront-js-utils/trace-id-for";
import type { ReleaseRecord } from "@repo/shared-common/release-table";
import {
  messageFor,
  queuedRecord,
  RELEASE_ID,
  REQUESTED_AT,
  VERSION,
} from "@repo/shared-common/testing";
import { afterEach, describe, expect, it, vi } from "vitest";

import { awsError, FakeTable } from "../../test/helpers.ts";
import type { SqsEvent, SqsRecord } from "../worker/types.ts";
import { createDeadLetterHandler } from "./handler.ts";

const MESSAGE_ID = "059f36b4-87a3-44ab-83d2-661975830a7d";

// The clock, an hour after the release was asked for.
const NOW = REQUESTED_AT + 60 * 60 * 1000;

const TRACE_ID = "1-6b49d200-0123456789abcdef01234567";

function event(
  body: string,
  messageAttributes: SqsRecord["messageAttributes"] = {
    traceId: { stringValue: TRACE_ID },
  },
): SqsEvent {
  return {
    Records: [
      {
        messageId: MESSAGE_ID,
        body,
        attributes: { SentTimestamp: String(REQUESTED_AT) },
        messageAttributes,
      },
    ],
  };
}

function captureLogs() {
  const lines: unknown[] = [];
  vi.spyOn(console, "log").mockImplementation((line: string) => {
    lines.push(JSON.parse(line));
  });
  return lines;
}

const IDS = {
  traceId: TRACE_ID,
  lambdaRequestId: "lambda-request-1",
  functionVersion: "$LATEST",
};

function handlerWith(table: FakeTable) {
  const handler = createDeadLetterHandler({ table, now: () => NOW });
  return (sqsEvent: SqsEvent) =>
    handler(sqsEvent, {
      awsRequestId: IDS.lambdaRequestId,
      functionVersion: IDS.functionVersion,
    });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("createDeadLetterHandler", () => {
  it.each<[string, Partial<ReleaseRecord>]>([
    [
      "failed at a step",
      {
        status: "failed",
        attempts: 3,
        step: "create-function",
        reason: "EniLimitExceeded",
      },
    ],
    ["stopped with its function", { status: "releasing", attempts: 3 }],
    ["never claimed", { status: "queued" }],
  ])(
    "gives up a release that %s, keeping why, and lets the message go",
    async (_, state) => {
      const logs = captureLogs();
      const table = new FakeTable(queuedRecord(state));

      const response = await handlerWith(table)(event(messageFor()));

      expect(response).toEqual({ batchItemFailures: [] });
      expect(table.record).toMatchObject({
        status: "abandoned",
        updatedAt: NOW,
        ...(state.step !== undefined && { step: state.step }),
        ...(state.reason !== undefined && { reason: state.reason }),
      });
      expect(logs).toEqual([
        expect.objectContaining({
          level: "ERROR",
          environment: "development",
          domain: "example",
          telemetry: {
            event: "release_abandoned",
            details: expect.objectContaining({
              releaseId: RELEASE_ID,
              version: VERSION,
              status: state.status,
              attempts: state.attempts ?? 0,
            }) as unknown,
          },
        }),
      ]);
    },
  );

  it.each<[ReleaseRecord["status"]]>([
    ["released"],
    ["refused"],
    ["abandoned"],
  ])(
    "lets the message go for a release already %s, changing nothing",
    async (status) => {
      const logs = captureLogs();
      const table = new FakeTable(queuedRecord({ status }));

      const response = await handlerWith(table)(event(messageFor()));

      expect(response).toEqual({ batchItemFailures: [] });
      expect(table.calls).toEqual([]);
      expect(logs).toEqual([
        expect.objectContaining({
          level: "INFO",
          telemetry: expect.objectContaining({
            event: "release_not_abandoned",
          }) as unknown,
        }),
      ]);
    },
  );

  // A handler that stopped after recording leaves the message to come again.
  it("changes nothing the second time a message comes", async () => {
    captureLogs();
    const table = new FakeTable(queuedRecord({ status: "failed" }));
    const handle = handlerWith(table);

    await handle(event(messageFor()));
    const response = await handle(event(messageFor()));

    expect(response).toEqual({ batchItemFailures: [] });
    expect(table.calls).toEqual(["abandon"]);
  });

  it.each(["get", "abandon"])(
    "gives the message back when the table fails to %s",
    async (call) => {
      const logs = captureLogs();
      const table = new FakeTable(queuedRecord({ status: "failed" }));
      table.failures.set(
        call,
        awsError("ProvisionedThroughputExceededException", "SYNTHETIC"),
      );

      const response = await handlerWith(table)(event(messageFor()));

      expect(response).toEqual({
        batchItemFailures: [{ itemIdentifier: MESSAGE_ID }],
      });
      expect(logs).toEqual([
        expect.objectContaining({
          telemetry: {
            event: "release_failed",
            details: expect.objectContaining({
              step: "abandon",
              reason: "ProvisionedThroughputExceededException",
            }) as unknown,
          },
        }),
      ]);
      expect(JSON.stringify(logs)).not.toContain("SYNTHETIC");
    },
  );

  it.each<[string, string, string]>([
    ["a message that names no release", "SYNTHETIC text", "release_invalid"],
    ["a release the table doesn't hold", messageFor(), "release_unknown"],
  ])("lets go of %s, naming nothing from it", async (_, body, logged) => {
    const logs = captureLogs();

    const response = await handlerWith(new FakeTable())(event(body));

    expect(response).toEqual({ batchItemFailures: [] });
    expect(logs).toEqual([
      {
        level: "ERROR",
        message: "telemetry",
        ...IDS,
        telemetry: {
          event: logged,
          details: { messageId: MESSAGE_ID, durationMs: 0 },
        },
      },
    ]);
  });

  it.each<[string, unknown]>([
    ["an event with no records", {}],
    ["no event at all", null],
    ["records that aren't a list", { Records: "SYNTHETIC" }],
    ["a record that isn't one", { Records: [null] }],
    [
      "a message ID that isn't text",
      { Records: [{ messageId: { text: "SYNTHETIC" }, body: messageFor() }] },
    ],
    [
      "a body that isn't text",
      { Records: [{ messageId: "SYNTHETIC", body: 5 }] },
    ],
  ])("lets go of %s, naming nothing from it", async (_, forged) => {
    const logs = captureLogs();

    const response = await handlerWith(new FakeTable())(forged as SqsEvent);

    expect(response).toEqual({ batchItemFailures: [] });
    expect(logs).toEqual([
      {
        level: "ERROR",
        message: "telemetry",
        ...IDS,
        traceId: traceIdFor("lambda-request-1", NOW / 1000),
        telemetry: { event: "release_invalid", details: { durationMs: 0 } },
      },
    ]);
  });

  it("logs no message ID that isn't of one's form, nor text beside it", async () => {
    const logs = captureLogs();

    const response = await handlerWith(new FakeTable())({
      Records: [
        {
          messageId: "SYNTHETIC",
          body: "SYNTHETIC",
          attributes: { SentTimestamp: { valueOf: "SYNTHETIC" } },
          messageAttributes: null,
        },
      ],
    } as unknown as SqsEvent);

    expect(response).toEqual({ batchItemFailures: [] });
    expect(logs).toEqual([
      expect.objectContaining({
        telemetry: { event: "release_invalid", details: { durationMs: 0 } },
      }),
    ]);
  });
});
