import { releaseRequestedAt, type ScanStatus } from "@repo/shared-common";
import {
  type ReleaseOutcome,
  type ReleaseTable,
  releaseTarget,
} from "@repo/shared-common/release-table";
import { describeUnexpectedError } from "@repo/utils/describe-unexpected-error";

import type { MessageLog } from "./message.ts";
import { askedFor, eachMessage, releaseFor } from "./message.ts";
import {
  release,
  type ReleaseAws,
  ReleaseFailure,
  type TimeLeft,
} from "./release.ts";
import type { ReleaseEventName } from "./telemetry.ts";
import {
  type LambdaContext,
  RELEASE_RETENTION_SECONDS,
  RELEASE_TIMEOUT_SECONDS,
  type ReleaseConfig,
  type ReleaseTarget,
  type SqsBatchResponse,
  type SqsEvent,
} from "./types.ts";

// What a release keeps back from its waits, in milliseconds: the time to move `live` and record
// how it went before Lambda stops the worker. A wait that runs out fails the attempt, and the
// queue gives it to another, which picks up where Lambda is.
const RECORDING_TIME_MS = 30_000;

// The oldest a release the queue delivers can be, in milliseconds. An attempt's length is added,
// because the ID is made just before the message is sent, and Lambda may hold a message briefly.
const OLDEST_RELEASE_MS =
  (RELEASE_RETENTION_SECONDS + RELEASE_TIMEOUT_SECONDS) * 1000;

export interface ReleaseHandlerOptions {
  readonly config: ReleaseConfig;
  readonly aws: ReleaseAws;
  readonly table: ReleaseTable;
  /** The time now, in milliseconds. */
  readonly now: () => number;
}

// Runs the release each message names, as the release table records it. Anything IAM lets invoke
// the function could write the event, so a message is only a key: what is released is the
// record's, which only the pipeline API writes. A final release isn't run again however often it
// is named, nor is one older than the queue keeps. Any other may be, even while an attempt runs:
// Lambda is the record of what is deployed, and every step reads it before acting, so an attempt
// at what is done changes nothing.
//
// The outcome is recorded before the message is let go, so a message is let go only once the
// table says what happened. One that names no release is logged and let go, since there is
// nothing to record. One that might go differently next time is given back to the queue, which
// delivers it again and, after a few tries, moves it to the dead-letter queue. The handler never
// throws, so the runtime never prints an error, whose text can quote a request.
export function createReleaseHandler(options: ReleaseHandlerOptions) {
  // A map, because the names looked up come from the table.
  const targets = new Map<string, ReleaseTarget>(
    options.config.targets.map((target) => [
      releaseTarget(target.environment, target.domain),
      target,
    ]),
  );

  return (
    event: SqsEvent,
    context: LambdaContext,
  ): Promise<SqsBatchResponse> => {
    const timeLeft = () =>
      context.getRemainingTimeInMillis() - RECORDING_TIME_MS;
    return eachMessage(event, { context, now: options.now }, (log, body) =>
      handle(options, targets, timeLeft, log, body),
    );
  };
}

// Whether the message is done with, released or not. `false` gives it back to the queue.
async function handle(
  options: ReleaseHandlerOptions,
  targets: ReadonlyMap<string, ReleaseTarget>,
  timeLeft: TimeLeft,
  log: MessageLog,
  body: string,
): Promise<boolean> {
  const found = await releaseFor(options.table, body, log, "read-record");
  if (typeof found === "boolean") return found;
  const { key, record } = found;

  // The names are the table's from here on.
  const asked = askedFor(record);
  // Recorded over the claim, so never over what another writer recorded since.
  const finish = async (outcome: ReleaseOutcome) => {
    try {
      await options.table.finish(key, outcome, options.now(), "releasing");
      return true;
    } catch (error) {
      return log.failed("record-outcome", error, asked);
    }
  };

  let claimed: boolean;
  try {
    claimed = await options.table.claim(key, options.now());
  } catch (error) {
    return log.failed("claim", error, asked);
  }
  // Only a final release can't be claimed, so there is nothing more to record.
  if (!claimed) {
    log.write("INFO", "release_not_claimed", {
      ...asked,
      status: record.status,
    });
    return true;
  }

  const target = targets.get(releaseTarget(record.environment, record.domain));
  if (target === undefined) {
    log.write("ERROR", "release_unknown_target", asked);
    return finish({ status: "refused", reason: "unknown-target" });
  }

  // The queue no longer holds it, so something else named it.
  if (options.now() - releaseRequestedAt(record.id) > OLDEST_RELEASE_MS) {
    log.write("ERROR", "release_expired", asked);
    return finish({ status: "refused", reason: "expired" });
  }

  // What GuardDuty said of the bundle, if this attempt got as far as reading it. Logged however
  // the release then went, and never recorded: the tag is the record.
  const scan: { scanStatus?: ScanStatus } = {};
  let outcome: ReleaseOutcome;
  try {
    const released = await release(
      options.aws,
      options.config.bucket,
      target,
      record,
      timeLeft,
      {
        // So the record says where a release is while it runs, which a pipeline waiting on a
        // slow step, such as a scan, can read.
        began: async (step) => {
          try {
            await options.table.progress(key, step, options.now());
          } catch {
            // Only a courtesy: a step runs whether or not it could be recorded.
          }
        },
        scanned: (scanStatus) => {
          scan.scanStatus = scanStatus;
        },
      },
    );
    log.write("INFO", "release_done", { ...asked, ...released, ...scan });
    outcome = { status: "released", ...released };
  } catch (error) {
    const failure = error instanceof ReleaseFailure ? error : undefined;
    const retry = failure?.retry ?? true;
    const reason = failure?.reason ?? "unexpected";
    // A domain that releases quickly sees releases superseded, and nothing is wrong.
    const superseded = reason === "superseded";
    log.write(superseded ? "INFO" : "ERROR", eventOf(retry, superseded), {
      ...asked,
      ...(failure !== undefined && { step: failure.step }),
      reason,
      ...scan,
      frames: describeUnexpectedError(failure?.cause ?? error).frames,
    });
    outcome = {
      status: retry ? "failed" : "refused",
      step: failure?.step,
      reason,
    };
  }
  return (await finish(outcome)) && outcome.status !== "failed";
}

function eventOf(retry: boolean, superseded: boolean): ReleaseEventName {
  if (superseded) return "release_superseded";
  return retry ? "release_failed" : "release_refused";
}
