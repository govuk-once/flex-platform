import { traceIdFor } from "@repo/cloudfront-js-utils/trace-id-for";
import {
  COMMIT,
  messageFor,
  queuedRecord,
  RELEASE_ID,
  releaseIdAt,
  REQUEST,
  REQUESTED_AT,
  SHA256,
  VERSION,
} from "@repo/shared-common/testing";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  awsError,
  CONFIG,
  fakeAws,
  FakeLambda,
  FakeTable,
} from "../../test/helpers.ts";
import { createReleaseHandler } from "./handler.ts";
import type { ReleaseAws } from "./release.ts";
import {
  RELEASE_RETENTION_SECONDS,
  RELEASE_TIMEOUT_SECONDS,
  type SqsEvent,
  type SqsRecord,
} from "./types.ts";

const MESSAGE_ID = "059f36b4-87a3-44ab-83d2-661975830a7d";

// The worker's clock, a second after the release was asked for.
const NOW = REQUESTED_AT + 1000;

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

const LAMBDA_FIELDS = {
  traceId: TRACE_ID,
  lambdaRequestId: "lambda-request-1",
  functionVersion: "$LATEST",
};

// Lambda's context, with this much of the worker's time left.
function contextWith(remainingMs: number) {
  return {
    awsRequestId: LAMBDA_FIELDS.lambdaRequestId,
    functionVersion: LAMBDA_FIELDS.functionVersion,
    getRemainingTimeInMillis: () => remainingMs,
  };
}

function handlerWith(aws: ReleaseAws, table: FakeTable, now = NOW) {
  const handler = createReleaseHandler({
    config: CONFIG,
    aws,
    table,
    now: () => now,
  });
  return (sqsEvent: SqsEvent) => handler(sqsEvent, contextWith(14 * 60_000));
}

// What the release is for, which each line about it holds at its top.
const TARGET = { environment: "development", domain: "example" };

const ASKED = {
  releaseId: RELEASE_ID,
  version: VERSION,
  sha256: SHA256,
  runId: "12345678901",
  commit: COMMIT,
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("createReleaseHandler", () => {
  it("releases what the table records, records how it went, and logs it", async () => {
    const logs = captureLogs();
    const lambda = new FakeLambda();
    const table = new FakeTable(queuedRecord());

    const response = await handlerWith(
      fakeAws(lambda).aws,
      table,
    )(event(messageFor()));

    expect(response).toEqual({ batchItemFailures: [] });
    expect(lambda.alias).toEqual({
      functionVersion: "1",
      revisionId: "revision-1",
      releaseId: RELEASE_ID,
      version: VERSION,
    });
    expect(table.record).toEqual(
      queuedRecord({
        status: "released",
        attempts: 1,
        updatedAt: NOW,
        functionVersion: "1",
        created: true,
        moved: true,
      }),
    );
    expect(logs).toEqual([
      {
        level: "INFO",
        message: "telemetry",
        ...LAMBDA_FIELDS,
        ...TARGET,
        telemetry: {
          event: "release_done",
          details: {
            messageId: MESSAGE_ID,
            durationMs: 0,
            ...ASKED,
            functionVersion: "1",
            created: true,
            moved: true,
            scanStatus: "NO_THREATS_FOUND",
          },
        },
      },
    ]);
  });

  // What the pipeline API answers with while the release runs, so a pipeline sees where it is.
  it("records each step as it starts, and no step on a release that succeeded", async () => {
    captureLogs();
    const table = new FakeTable(queuedRecord());

    await handlerWith(
      fakeAws(new FakeLambda()).aws,
      table,
    )(event(messageFor()));

    expect(table.steps).toEqual([
      "check-order",
      "check-scan",
      "check-bundle",
      "read-network",
      "read-function",
      "create-function",
      "check-code",
      "publish-version",
      "move-alias",
    ]);
    expect(table.record).not.toHaveProperty("step");
  });

  it("releases all the same when no step can be recorded", async () => {
    captureLogs();
    const table = new FakeTable(queuedRecord());
    table.failures.set("progress", new TypeError("SYNTHETIC"));

    const response = await handlerWith(
      fakeAws(new FakeLambda()).aws,
      table,
    )(event(messageFor()));

    expect(response).toEqual({ batchItemFailures: [] });
    expect(table.record).toMatchObject({ status: "released" });
  });

  it("gives the release's waits what is left of the worker's time, less the time to record how it went", async () => {
    captureLogs();
    const { aws, timeLimits } = fakeAws(new FakeLambda());
    const handler = createReleaseHandler({
      config: CONFIG,
      aws,
      table: new FakeTable(queuedRecord()),
      now: () => NOW,
    });

    await handler(event(messageFor()), contextWith(600_000));

    expect(timeLimits.map((timeLeft) => timeLeft())).toEqual([570_000]);
  });

  // Anything IAM lets invoke the function can write its event. Only the API records a release.
  it("acts on nothing for a release the table doesn't hold", async () => {
    const logs = captureLogs();
    const lambda = new FakeLambda();
    const { aws, assumed, read } = fakeAws(lambda);

    const response = await handlerWith(
      aws,
      new FakeTable(),
    )(event(messageFor()));

    expect(response).toEqual({ batchItemFailures: [] });
    expect([...assumed, ...read, ...lambda.calls]).toEqual([]);
    expect(logs).toEqual([
      {
        level: "ERROR",
        message: "telemetry",
        ...LAMBDA_FIELDS,
        telemetry: {
          event: "release_unknown",
          details: { messageId: MESSAGE_ID, durationMs: 0 },
        },
      },
    ]);
  });

  it("releases what the table says, whatever else the message holds", async () => {
    captureLogs();
    const lambda = new FakeLambda();
    const { aws, read } = fakeAws(lambda);
    const body = JSON.stringify({
      ...JSON.parse(messageFor()),
      sha256: "0".repeat(64),
    });

    await handlerWith(aws, new FakeTable(queuedRecord()))(event(body));

    expect(read).toEqual([]);
  });

  // A message sent again, however it was got, runs nothing a second time.
  it.each<[string, Parameters<typeof queuedRecord>[0]]>([
    ["released", { status: "released", functionVersion: "1" }],
    ["refused", { status: "refused", reason: "bundle-hash" }],
  ])(
    "runs nothing for a release that is %s, and lets it go",
    async (_, state) => {
      const logs = captureLogs();
      const lambda = new FakeLambda();
      const { aws, assumed } = fakeAws(lambda);
      const table = new FakeTable(queuedRecord(state));

      const response = await handlerWith(aws, table)(event(messageFor()));

      expect(response).toEqual({ batchItemFailures: [] });
      expect(assumed).toEqual([]);
      expect(table.record).toEqual(queuedRecord(state));
      expect(logs).toEqual([
        expect.objectContaining({
          telemetry: {
            event: "release_not_claimed",
            details: expect.objectContaining({
              releaseId: RELEASE_ID,
              status: state?.status,
            }) as unknown,
          },
        }),
      ]);
    },
  );

  it.each<[string, Parameters<typeof queuedRecord>[0]]>([
    ["failed", { status: "failed", step: "update-code", reason: "x" }],
    // An attempt that stopped with its function, or one still running: either way Lambda says
    // what is done.
    ["releasing", { status: "releasing" }],
    // Anything that can invoke the dead-letter worker could have it give up a release the queue
    // still holds.
    ["abandoned", { status: "abandoned", reason: "EniLimitExceeded" }],
  ])("tries a release again that is %s", async (_, state) => {
    captureLogs();
    const lambda = new FakeLambda();
    const table = new FakeTable(queuedRecord({ ...state, attempts: 1 }));

    await handlerWith(fakeAws(lambda).aws, table)(event(messageFor()));

    expect(table.record).toMatchObject({ status: "released", attempts: 2 });
    expect(table.record).not.toHaveProperty("step");
  });

  it("records a release live already names as released, changing nothing in Lambda", async () => {
    captureLogs();
    const lambda = new FakeLambda({
      versions: ["1"],
      alias: {
        functionVersion: "1",
        revisionId: "revision-1",
        releaseId: RELEASE_ID,
        version: VERSION,
      },
    });
    const table = new FakeTable(
      queuedRecord({ status: "releasing", attempts: 1 }),
    );

    const response = await handlerWith(
      fakeAws(lambda).aws,
      table,
    )(event(messageFor()));

    expect(response).toEqual({ batchItemFailures: [] });
    expect(lambda.calls).toEqual(["getAlias"]);
    expect(table.record).toMatchObject({
      status: "released",
      functionVersion: "1",
      moved: false,
    });
  });

  // Recorded first, then given back, so the next delivery finds the release as it was left.
  it("gives the message back when another writer recorded the release since the claim", async () => {
    const logs = captureLogs();
    const table = new FakeTable(queuedRecord());
    const finish = table.finish.bind(table);
    table.finish = (key, outcome, now, from) => {
      table.records.set(
        `development/example/${RELEASE_ID}`,
        queuedRecord({ status: "released", functionVersion: "9" }),
      );
      return finish(
        key,
        { ...outcome, status: "failed", reason: "x" },
        now,
        from,
      );
    };

    const response = await handlerWith(
      fakeAws(new FakeLambda()).aws,
      table,
    )(event(messageFor()));

    expect(response).toEqual({
      batchItemFailures: [{ itemIdentifier: MESSAGE_ID }],
    });
    expect(table.record).toMatchObject({
      status: "released",
      functionVersion: "9",
    });
    expect(logs).toContainEqual(
      expect.objectContaining({
        telemetry: expect.objectContaining({
          event: "release_failed",
          details: expect.objectContaining({
            step: "record-outcome",
          }) as unknown,
        }) as unknown,
      }),
    );
  });

  it("gives a release that failed back to the queue, recording the step and AWS's code for why", async () => {
    const logs = captureLogs();
    const lambda = new FakeLambda();
    lambda.failures.set(
      "createFunction",
      awsError("TooManyRequestsException", "SYNTHETIC request text"),
    );
    const table = new FakeTable(queuedRecord());

    const response = await handlerWith(
      fakeAws(lambda).aws,
      table,
    )(event(messageFor()));

    expect(response).toEqual({
      batchItemFailures: [{ itemIdentifier: MESSAGE_ID }],
    });
    expect(table.record).toMatchObject({
      status: "failed",
      step: "create-function",
      reason: "TooManyRequestsException",
    });
    // The scan was read before the release stopped, so the log line still says what it found.
    // The record never does: the bundle's tag is the record.
    expect(table.record).not.toHaveProperty("scanStatus");
    expect(logs).toEqual([
      expect.objectContaining({
        level: "ERROR",
        telemetry: {
          event: "release_failed",
          details: expect.objectContaining({
            step: "create-function",
            reason: "TooManyRequestsException",
            scanStatus: "NO_THREATS_FOUND",
            frames: expect.any(Array) as unknown,
          }) as unknown,
        },
      }),
    ]);
    expect(JSON.stringify(logs)).not.toContain("SYNTHETIC");
  });

  it("lets go of a release that can never succeed, recording it refused", async () => {
    const logs = captureLogs();
    const table = new FakeTable(queuedRecord());

    const response = await handlerWith(
      fakeAws(new FakeLambda(), { held: "0".repeat(64) }).aws,
      table,
    )(event(messageFor()));

    expect(response).toEqual({ batchItemFailures: [] });
    expect(table.record).toMatchObject({
      status: "refused",
      step: "check-bundle",
      reason: "bundle-hash",
    });
    expect(logs).toEqual([
      expect.objectContaining({
        telemetry: expect.objectContaining({
          event: "release_refused",
        }) as unknown,
      }),
    ]);
  });

  it("lets go of a release whose bundle GuardDuty flagged, recording what it found, and makes nothing of it", async () => {
    const logs = captureLogs();
    const lambda = new FakeLambda();
    const table = new FakeTable(queuedRecord());
    const { aws, read } = fakeAws(lambda, { tag: "THREATS_FOUND" });

    const response = await handlerWith(aws, table)(event(messageFor()));

    expect(response).toEqual({ batchItemFailures: [] });
    expect(table.record).toEqual(
      queuedRecord({
        status: "refused",
        attempts: 1,
        updatedAt: NOW,
        step: "check-scan",
        reason: "threats-found",
      }),
    );
    expect(logs).toEqual([
      expect.objectContaining({
        level: "ERROR",
        telemetry: {
          event: "release_refused",
          details: expect.objectContaining({
            step: "check-scan",
            reason: "threats-found",
            scanStatus: "THREATS_FOUND",
          }) as unknown,
        },
      }),
    ]);
    expect(read).toEqual([]);
    expect(lambda.calls).toEqual(["getAlias"]);
  });

  it("gives a release whose bundle has no tag yet back to the queue, logging no scan", async () => {
    const logs = captureLogs();
    const table = new FakeTable(queuedRecord());

    const response = await handlerWith(
      fakeAws(new FakeLambda(), { tag: null }).aws,
      table,
    )(event(messageFor()));

    expect(response).toEqual({
      batchItemFailures: [{ itemIdentifier: MESSAGE_ID }],
    });
    expect(table.record).toEqual(
      queuedRecord({
        status: "failed",
        attempts: 1,
        updatedAt: NOW,
        step: "check-scan",
        reason: "scan-pending",
      }),
    );
    expect(logs).toEqual([
      expect.objectContaining({
        telemetry: expect.objectContaining({
          event: "release_failed",
        }) as unknown,
      }),
    ]);
    expect(JSON.stringify(logs)).not.toContain("scanStatus");
  });

  // A domain that releases quickly sees releases superseded, and nothing is wrong.
  it("refuses a release of an earlier version than live's for good, and logs it as no error", async () => {
    const logs = captureLogs();
    const lambda = new FakeLambda({
      versions: ["1"],
      alias: {
        functionVersion: "1",
        revisionId: "revision-1",
        releaseId: releaseIdAt(-1),
        version: "1.5.0",
      },
    });
    const table = new FakeTable(queuedRecord());

    const response = await handlerWith(
      fakeAws(lambda).aws,
      table,
    )(event(messageFor()));

    expect(response).toEqual({ batchItemFailures: [] });
    expect(table.record).toMatchObject({
      status: "refused",
      step: "check-order",
      reason: "superseded",
    });
    expect(logs).toEqual([
      expect.objectContaining({
        level: "INFO",
        ...TARGET,
        telemetry: expect.objectContaining({
          event: "release_superseded",
          details: expect.objectContaining({
            ...ASKED,
            step: "check-order",
            reason: "superseded",
          }) as unknown,
        }) as unknown,
      }),
    ]);
  });

  it("records an unexpected failure with no step", async () => {
    captureLogs();
    const { aws } = fakeAws(new FakeLambda());
    aws.deployAs = () => {
      throw new TypeError("SYNTHETIC");
    };
    const table = new FakeTable(queuedRecord());

    await handlerWith(aws, table)(event(messageFor()));

    expect(table.record).toMatchObject({
      status: "failed",
      reason: "unexpected",
    });
    expect(table.record).not.toHaveProperty("step");
  });

  it("refuses a release for a domain the config holds no target for", async () => {
    const logs = captureLogs();
    const record = queuedRecord({ domain: "elsewhere" });
    const table = new FakeTable(record);
    const lambda = new FakeLambda();

    const response = await handlerWith(
      fakeAws(lambda).aws,
      table,
    )(event(messageFor(record)));

    expect(response).toEqual({ batchItemFailures: [] });
    expect(lambda.calls).toEqual([]);
    expect(
      table.records.get(`development/elsewhere/${RELEASE_ID}`),
    ).toMatchObject({ status: "refused", reason: "unknown-target" });
    expect(logs).toEqual([
      expect.objectContaining({
        telemetry: expect.objectContaining({
          event: "release_unknown_target",
        }) as unknown,
      }),
    ]);
  });

  const OLDEST =
    REQUESTED_AT + (RELEASE_RETENTION_SECONDS + RELEASE_TIMEOUT_SECONDS) * 1000;

  it.each(["queued", "releasing", "failed", "abandoned"] as const)(
    "refuses for good a release recorded %s that is older than the queue keeps",
    async (status) => {
      const logs = captureLogs();
      const table = new FakeTable(queuedRecord({ status }));
      const lambda = new FakeLambda();
      const handler = handlerWith(fakeAws(lambda).aws, table, OLDEST + 1);

      const response = await handler(event(messageFor()));
      await handler(event(messageFor()));

      expect(response).toEqual({ batchItemFailures: [] });
      expect(lambda.calls).toEqual([]);
      expect(table.record).toMatchObject({
        status: "refused",
        reason: "expired",
        attempts: 1,
      });
      expect(logs).toEqual(
        ["release_expired", "release_not_claimed"].map(
          (name) =>
            expect.objectContaining({
              ...TARGET,
              telemetry: expect.objectContaining({ event: name }) as unknown,
            }) as unknown,
        ),
      );
    },
  );

  it("runs a late attempt at a release the queue may still hold", async () => {
    captureLogs();
    const table = new FakeTable(
      queuedRecord({ status: "failed", attempts: 2, reason: "Throttling" }),
    );

    await handlerWith(
      fakeAws(new FakeLambda()).aws,
      table,
      OLDEST,
    )(event(messageFor()));

    expect(table.record).toMatchObject({ status: "released", attempts: 3 });
  });

  it.each(["get", "claim", "finish"])(
    "gives the message back when the table fails to %s",
    async (call) => {
      const logs = captureLogs();
      const table = new FakeTable(queuedRecord());
      table.failures.set(
        call,
        awsError("ProvisionedThroughputExceededException"),
      );

      const response = await handlerWith(
        fakeAws(new FakeLambda()).aws,
        table,
      )(event(messageFor()));

      expect(response).toEqual({
        batchItemFailures: [{ itemIdentifier: MESSAGE_ID }],
      });
      expect(logs).toContainEqual(
        expect.objectContaining({
          telemetry: {
            event: "release_failed",
            details: expect.objectContaining({
              reason: "ProvisionedThroughputExceededException",
            }) as unknown,
          },
        }),
      );
    },
  );

  it.each<[string, SqsRecord["messageAttributes"]]>([
    ["no trace ID", {}],
    [
      "one without a trace ID's form",
      { traceId: { stringValue: "SYNTHETIC" } },
    ],
  ])(
    "traces a message with %s by its own ID and when it was first sent, the same on every attempt",
    async (_, attributes) => {
      const logs = captureLogs();
      const handler = handlerWith(
        fakeAws(new FakeLambda()).aws,
        new FakeTable(),
      );

      await handler(event("SYNTHETIC", attributes));
      await handler(event("SYNTHETIC", attributes));

      const traceId = traceIdFor(MESSAGE_ID, REQUESTED_AT / 1000);
      expect(logs).toEqual([
        expect.objectContaining({ traceId }),
        expect.objectContaining({ traceId }),
      ]);
      expect(JSON.stringify(logs)).not.toContain("SYNTHETIC");
    },
  );

  it.each<[string, SqsRecord["attributes"]]>([
    ["no time it was sent", undefined],
    ["a time that isn't one", { SentTimestamp: "-5000" }],
  ])(
    "traces a message with neither a trace ID nor %s by when the worker took it",
    async (_, attributes) => {
      const logs = captureLogs();
      const handler = handlerWith(
        fakeAws(new FakeLambda()).aws,
        new FakeTable(),
      );

      await handler({
        Records: [
          {
            messageId: MESSAGE_ID,
            body: "{}",
            ...(attributes !== undefined && { attributes }),
          },
        ],
      });

      expect(logs).toEqual([
        expect.objectContaining({
          traceId: traceIdFor(MESSAGE_ID, NOW / 1000),
        }),
      ]);
    },
  );

  it.each<[string, string]>([
    ["a message that names no release", "SYNTHETIC text"],
    ["a message that holds a request", JSON.stringify(REQUEST)],
  ])("lets go of %s, naming nothing from it", async (_, body) => {
    const logs = captureLogs();

    const response = await handlerWith(
      fakeAws(new FakeLambda()).aws,
      new FakeTable(),
    )(event(body));

    expect(response).toEqual({ batchItemFailures: [] });
    expect(logs).toEqual([
      {
        level: "ERROR",
        message: "telemetry",
        ...LAMBDA_FIELDS,
        telemetry: {
          event: "release_invalid",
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

    const response = await handlerWith(
      fakeAws(new FakeLambda()).aws,
      new FakeTable(),
    )(forged as SqsEvent);

    expect(response).toEqual({ batchItemFailures: [] });
    expect(logs).toEqual([
      {
        level: "ERROR",
        message: "telemetry",
        ...LAMBDA_FIELDS,
        traceId: traceIdFor("lambda-request-1", NOW / 1000),
        telemetry: { event: "release_invalid", details: { durationMs: 0 } },
      },
    ]);
  });

  it("logs no message ID that isn't of one's form, nor text beside it", async () => {
    const logs = captureLogs();

    const response = await handlerWith(
      fakeAws(new FakeLambda()).aws,
      new FakeTable(),
    )({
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
