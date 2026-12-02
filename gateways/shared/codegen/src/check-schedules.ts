import { isRecord } from "@repo/utils/is-record";
import { parseDuration } from "@repo/utils/parse-duration";
import { sortedNames } from "@repo/utils/sorted-names";

import type { AnyGatewayConfig } from "./load-config.ts";
import { expressionProblems } from "./schedule-expression.ts";

// A schedule's name is the last part of its function's and its roles' names, after the gateway's
// id. An id may hold hyphens, so a name holds none, and the two split one way. The length leaves
// room for the rest of a role's name in IAM's 64 characters.
const NAME = /^[a-z][A-Za-z\d]*$/;
const NAME_LENGTH = 24;

// EventBridge Scheduler's limit on a schedule's description.
const DESCRIPTION_LENGTH = 512;

// Lambda runs a function for 15 minutes at most, and takes its timeout in whole seconds.
const SECOND_MS = 1_000;
const LONGEST_TIMEOUT_MS = 15 * 60 * SECOND_MS;

// Held as anything, since what an untyped configuration grants may be anything.
const ACCESS: ReadonlySet<unknown> = new Set(["read", "read-write"]);

function nameProblems(name: string): string[] {
  const called = `schedule ${JSON.stringify(name)}`;
  const problems: string[] = [];
  if (!NAME.test(name)) {
    problems.push(
      `${called} must be named in letters and digits, starting with a lowercase letter`,
    );
  }
  if (name.length > NAME_LENGTH) {
    problems.push(
      `${called} has a name longer than ${String(NAME_LENGTH)} characters`,
    );
  }
  return problems;
}

// IAM reads a role's name without regard to case, so two schedules whose names differ only by it
// would ask for the same role.
function caseProblems(names: readonly string[]): string[] {
  const byLowercase = new Map<string, string[]>();
  for (const name of names) {
    const key = name.toLowerCase();
    byLowercase.set(key, [...(byLowercase.get(key) ?? []), name]);
  }
  return [...byLowercase.values()]
    .filter((alike) => alike.length > 1)
    .map(
      (alike) =>
        `schedules ${sortedNames(alike)
          .map((name) => JSON.stringify(name))
          .join(" and ")} differ only by case, which a role's name ignores`,
    );
}

function timeoutProblems(called: string, timeout: unknown): string[] {
  if (timeout === undefined) return [];
  let ms: number;
  try {
    if (typeof timeout !== "string") throw new TypeError("not a string");
    ms = parseDuration(timeout);
  } catch {
    return [
      `${called} has a timeout, ${JSON.stringify(timeout)}, that is not a duration such as "60s"`,
    ];
  }
  return Number.isInteger(ms / SECOND_MS) &&
    ms >= SECOND_MS &&
    ms <= LONGEST_TIMEOUT_MS
    ? []
    : [
        `${called} has a timeout, ${JSON.stringify(timeout)}, that is not a whole number of seconds from 1s to 15m`,
      ];
}

function entryProblems(name: string, entry: unknown): string[] {
  const called = `schedule ${JSON.stringify(name)}`;
  if (!isRecord(entry)) return [`${called} must be an object`];
  const problems: string[] = [];

  const { description, schedule, secret, run } = entry;
  // It becomes the schedule's description and its alarms' text.
  if (typeof description !== "string" || description.trim() === "") {
    problems.push(`${called} must say what it does, as its description`);
  } else if (description.length > DESCRIPTION_LENGTH) {
    problems.push(
      `${called} has a description longer than ${String(DESCRIPTION_LENGTH)} characters`,
    );
  }

  if (typeof schedule === "string") {
    problems.push(
      ...expressionProblems(schedule).map(
        (problem) =>
          `${called} runs at ${JSON.stringify(schedule)}, which is not accepted: ${problem}`,
      ),
    );
  } else {
    problems.push(`${called} must say when it runs, as a cron expression`);
  }

  problems.push(...timeoutProblems(called, entry.timeout));

  // Leaving it out is how an entry grants nothing, so nothing else says so.
  if (secret !== undefined && !ACCESS.has(secret)) {
    problems.push(
      `${called} grants ${JSON.stringify(secret)}, which is no access to the secret: leave it out, or grant "read" or "read-write"`,
    );
  }

  if (typeof run !== "function") {
    problems.push(`${called} must give the function it runs, as run`);
  }

  return problems;
}

// What a gateway's schedules must be before anything is emitted for them. Each of these would
// otherwise fail when the gateway's stack is synthesised or deployed, or leave a schedule that
// never runs.
export function scheduleProblems(config: AnyGatewayConfig): string[] {
  const schedules: unknown = config.schedules;
  if (schedules === undefined) return [];
  if (!isRecord(schedules)) {
    return ["schedules must be an object of schedules by name"];
  }
  const names = Object.keys(schedules);
  if (names.length === 0) return [];

  const problems = caseProblems(names);
  for (const name of names) {
    problems.push(
      ...nameProblems(name),
      ...entryProblems(name, schedules[name]),
    );
  }
  return problems;
}
