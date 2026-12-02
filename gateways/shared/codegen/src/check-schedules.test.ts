import { describe, expect, it } from "vitest";

import { scheduleProblems } from "./check-schedules.ts";
import type { AnyGatewayConfig } from "./load-config.ts";

const never = () => Promise.reject(new Error("test driver runs nothing"));

const NIGHTLY = "cron(0 3 * * ? *)";

// A configuration as an untyped module could give it: the checks are for what the types miss.
function gateway(schedules: unknown): AnyGatewayConfig {
  return {
    id: "test",
    driver: {
      type: "stub",
      createExecutor: never,
      deriveSchemasModule: "file:///test-driver/derive.ts",
    },
    operations: {},
    schedules,
  } as AnyGatewayConfig;
}

const entry = (fields: Record<string, unknown> = {}) => ({
  description: "Tidies up",
  schedule: NIGHTLY,
  run: () => Promise.resolve(),
  ...fields,
});

describe("scheduleProblems", () => {
  it("accepts a gateway with no schedules", () => {
    expect(scheduleProblems(gateway(undefined))).toEqual([]);
    expect(scheduleProblems(gateway({}))).toEqual([]);
  });

  it("accepts a schedule at each level of access, with and without a timeout", () => {
    expect(
      scheduleProblems(
        gateway({
          tidy: entry(),
          check: entry({ secret: "read", timeout: "1s" }),
          rotateCredentials2: entry({ secret: "read-write", timeout: "15m" }),
          aNameOfTwentyFourLetters: entry({ timeout: "90s" }),
        }),
      ),
    ).toEqual([]);
  });

  it.each([[["tidy"]], ["tidy"], [null], [3]])(
    "refuses %j as the schedules",
    (schedules) => {
      expect(scheduleProblems(gateway(schedules))).toEqual([
        "schedules must be an object of schedules by name",
      ]);
    },
  );

  it.each(["Tidy", "tidy-up", "tidy_up", "2tidy", "tidy up", "tidÿ", ""])(
    "refuses the name %j",
    (name) => {
      expect(scheduleProblems(gateway({ [name]: entry() }))).toEqual([
        `schedule ${JSON.stringify(name)} must be named in letters and digits, starting with a lowercase letter`,
      ]);
    },
  );

  it("refuses a name longer than a role's name leaves room for", () => {
    expect(
      scheduleProblems(gateway({ aNameOfTwentyFiveLetters0: entry() })),
    ).toEqual([
      'schedule "aNameOfTwentyFiveLetters0" has a name longer than 24 characters',
    ]);
  });

  it("refuses names that differ only by case, once for each set", () => {
    expect(
      scheduleProblems(
        gateway({
          rotateKeys: entry(),
          tidy: entry(),
          rotatekeys: entry(),
          rotateKEYS: entry(),
        }),
      ),
    ).toEqual([
      'schedules "rotateKEYS" and "rotateKeys" and "rotatekeys" differ only by case, which a role\'s name ignores',
    ]);
  });

  it.each([undefined, "", "   ", 3])(
    "refuses %j as a description",
    (description) => {
      expect(
        scheduleProblems(gateway({ tidy: entry({ description }) })),
      ).toEqual(['schedule "tidy" must say what it does, as its description']);
    },
  );

  it("holds a description to the length a schedule takes", () => {
    expect(
      scheduleProblems(
        gateway({ tidy: entry({ description: "d".repeat(512) }) }),
      ),
    ).toEqual([]);
    expect(
      scheduleProblems(
        gateway({ tidy: entry({ description: "d".repeat(513) }) }),
      ),
    ).toEqual(['schedule "tidy" has a description longer than 512 characters']);
  });

  it("refuses an expression it does not accept, with each reason", () => {
    expect(
      scheduleProblems(
        gateway({
          hourly: entry({ schedule: "rate(1 hour)" }),
          wrong: entry({ schedule: "cron(60 24 * * ? *)" }),
        }),
      ),
    ).toEqual([
      'schedule "hourly" runs at "rate(1 hour)", which is not accepted: it must be cron(minutes hours day-of-month month day-of-week year): rate(...) and at(...) are not accepted',
      'schedule "wrong" runs at "cron(60 24 * * ? *)", which is not accepted: its minutes field holds 60, outside 0 to 59',
      'schedule "wrong" runs at "cron(60 24 * * ? *)", which is not accepted: its hours field holds 24, outside 0 to 23',
    ]);
  });

  it.each([undefined, 3, ["cron(0 3 * * ? *)"]])(
    "refuses %j as when it runs",
    (schedule) => {
      expect(scheduleProblems(gateway({ tidy: entry({ schedule }) }))).toEqual([
        'schedule "tidy" must say when it runs, as a cron expression',
      ]);
    },
  );

  it.each(["60", "a minute", "1h", 60, null])(
    "refuses %j as a timeout, which is not a duration",
    (timeout) => {
      expect(scheduleProblems(gateway({ tidy: entry({ timeout }) }))).toEqual([
        `schedule "tidy" has a timeout, ${JSON.stringify(timeout)}, that is not a duration such as "60s"`,
      ]);
    },
  );

  it.each(["0s", "999ms", "1.5s", "1500ms", "901s", "16m"])(
    "refuses a timeout of %s",
    (timeout) => {
      expect(scheduleProblems(gateway({ tidy: entry({ timeout }) }))).toEqual([
        `schedule "tidy" has a timeout, "${timeout}", that is not a whole number of seconds from 1s to 15m`,
      ]);
    },
  );

  it.each(["none", "write", "READ", true, null])(
    "refuses %j as access to the secret",
    (secret) => {
      expect(scheduleProblems(gateway({ tidy: entry({ secret }) }))).toEqual([
        `schedule "tidy" grants ${JSON.stringify(secret)}, which is no access to the secret: leave it out, or grant "read" or "read-write"`,
      ]);
    },
  );

  it.each([undefined, null, "rotate.ts", { run: "rotate" }])(
    "refuses %j as the script",
    (run) => {
      expect(scheduleProblems(gateway({ tidy: entry({ run }) }))).toEqual([
        'schedule "tidy" must give the function it runs, as run',
      ]);
    },
  );

  it.each([null, "cron(0 3 * * ? *)", [entry()]])(
    "refuses %j as a schedule",
    (value) => {
      expect(scheduleProblems(gateway({ tidy: value }))).toEqual([
        'schedule "tidy" must be an object',
      ]);
    },
  );

  it("reports every problem of every schedule at once", () => {
    expect(
      scheduleProblems(
        gateway({
          "tidy-up": entry({ timeout: "1h", secret: "write" }),
          check: { schedule: "cron(0 3 * * ? 2027)" },
        }),
      ),
    ).toEqual([
      'schedule "tidy-up" must be named in letters and digits, starting with a lowercase letter',
      'schedule "tidy-up" has a timeout, "1h", that is not a duration such as "60s"',
      'schedule "tidy-up" grants "write", which is no access to the secret: leave it out, or grant "read" or "read-write"',
      'schedule "check" must say what it does, as its description',
      'schedule "check" runs at "cron(0 3 * * ? 2027)", which is not accepted: its year field must be "*"',
      'schedule "check" must give the function it runs, as run',
    ]);
  });
});
