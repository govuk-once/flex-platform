// What the release worker and the dead-letter worker do alike with each message a queue gives
// them: take them one at a time, read the release a message names, and log as they go.

import { traceIdFor } from "@repo/cloudfront-js-utils/trace-id-for";
import type { InvocationContext } from "@repo/lambda-function";
import { invocationFields } from "@repo/lambda-function";
import type { ReleaseKey } from "@repo/shared-common/release-request";
import {
  parseReleaseMessage,
  releaseMessageTraceId,
} from "@repo/shared-common/release-request";
import type {
  ReleaseRecord,
  ReleaseTable,
} from "@repo/shared-common/release-table";
import { describeUnexpectedError } from "@repo/utils/describe-unexpected-error";
import { isRecord } from "@repo/utils/is-record";

import { reasonOf } from "./release.ts";
import type { ReleaseDetails, ReleaseEventName } from "./telemetry.ts";
import { logRelease } from "./telemetry.ts";
import type { SqsBatchResponse, SqsRecord } from "./types.ts";

// The form of an ID SQS gives a message, a UUID.
const MESSAGE_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

// Whether the queue could have written the record: what isn't one has no message to handle.
function isSqsRecord(record: unknown): record is SqsRecord {
  return (
    isRecord(record) &&
    typeof record["messageId"] === "string" &&
    typeof record["body"] === "string"
  );
}

/**
 * Handles each message in turn. `handle` answers whether the message is done with; one that isn't
 * is given back to the queue. Anything IAM lets invoke the function writes its event, so an event
 * or a record the queue didn't write is logged as invalid, with nothing from it, and let go.
 */
export async function eachMessage(
  event: unknown,
  options: MessageLogOptions,
  handle: (log: MessageLog, body: string) => Promise<boolean>,
): Promise<SqsBatchResponse> {
  const failures: { itemIdentifier: string }[] = [];
  const records: unknown = isRecord(event) ? event["Records"] : undefined;
  for (const record of Array.isArray(records) ? records : [undefined]) {
    if (!isSqsRecord(record)) {
      messageLog(undefined, options).write("ERROR", "release_invalid");
      continue;
    }
    // In order, one at a time: a FIFO batch holds a group's messages in the order they were sent.
    const done = await handle(messageLog(record, options), record.body); // NOSONAR
    if (!done) failures.push({ itemIdentifier: record.messageId });
  }
  return { batchItemFailures: failures };
}

export interface MessageLog {
  /** Logs a line about the message, with `details` beside the ones every line about it holds. */
  readonly write: (
    level: "INFO" | "ERROR",
    event: ReleaseEventName,
    details?: Partial<ReleaseDetails>,
  ) => void;
  /** Logs a step that failed, which may not next time, and gives the message back. */
  readonly failed: (
    step: string,
    error: unknown,
    details?: Partial<ReleaseDetails>,
  ) => false;
}

export interface MessageLogOptions {
  readonly context: InvocationContext;
  readonly now: () => number;
}

function messageLog(
  record: SqsRecord | undefined,
  { context, now }: MessageLogOptions,
): MessageLog {
  const started = now();

  const sent = record?.attributes?.SentTimestamp;
  const sentAt = typeof sent === "string" ? Number(sent) : Number.NaN;
  const messageId = record?.messageId;

  const lambdaFields = {
    traceId:
      releaseMessageTraceId(record?.messageAttributes ?? undefined) ??
      traceIdFor(
        messageId ?? context.awsRequestId,
        (Number.isSafeInteger(sentAt) && sentAt > 0 ? sentAt : started) / 1000,
      ),
    ...invocationFields(context),
  };

  const write: MessageLog["write"] = (level, event, details = {}) => {
    logRelease(level, event, lambdaFields, {
      ...(messageId !== undefined &&
        MESSAGE_ID.test(messageId) && { messageId }),
      durationMs: now() - started,
      ...details,
    });
  };

  return {
    write,
    failed: (step, error, details = {}) => {
      write("ERROR", "release_failed", {
        ...details,
        step,
        reason: reasonOf(error),
        frames: describeUnexpectedError(error).frames,
      });
      return false;
    },
  };
}

/**
 * The release a message names, as the table holds it. Otherwise whether the message is done with:
 * one that names no release, or one the table doesn't hold, is logged and let go, and a read that
 * failed is logged as `readStep` and given back.
 */
export async function releaseFor(
  table: ReleaseTable,
  body: string,
  log: MessageLog,
  readStep: string,
): Promise<{ key: ReleaseKey; record: ReleaseRecord } | boolean> {
  const key = parseReleaseMessage(body);
  if (key === undefined) {
    log.write("ERROR", "release_invalid");
    return true;
  }
  let record: ReleaseRecord | undefined;
  try {
    record = await table.get(key);
  } catch (error) {
    return log.failed(readStep, error);
  }
  if (record === undefined) {
    log.write("ERROR", "release_unknown");
    return true;
  }
  return { key, record };
}

/** What a release asked for, by the table's names, for the log. */
export function askedFor(record: ReleaseRecord): Partial<ReleaseDetails> {
  return {
    releaseId: record.id,
    environment: record.environment,
    domain: record.domain,
    version: record.version,
    sha256: record.sha256,
    runId: record.runId,
    commit: record.commit,
  };
}
