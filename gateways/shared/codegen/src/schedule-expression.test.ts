import { describe, expect, it } from "vitest";

import { expressionProblems, runsDaily } from "./schedule-expression.ts";

describe("expressionProblems", () => {
  it.each([
    "cron(0 3 * * ? *)",
    "cron(* * * * ? *)",
    "cron(0,30 9-17 ? * 2-6 *)",
    "cron(15 0 1,15 1-6,12 ? *)",
    "cron(59 23 31 12 ? *)",
    "cron(05 03 ? * 1,7 *)",
  ])("accepts %s", (expression) => {
    expect(expressionProblems(expression)).toEqual([]);
  });

  it.each([
    "rate(1 day)",
    "at(2026-12-02T03:00:00)",
    "0 3 * * ? *",
    "cron(0 3 * * ? *) ",
    "CRON(0 3 * * ? *)",
    "cron((0) 3 * * ? *)",
    "",
  ])("refuses %j, which is not a cron expression", (expression) => {
    expect(expressionProblems(expression)).toEqual([
      "it must be cron(minutes hours day-of-month month day-of-week year): rate(...) and at(...) are not accepted",
    ]);
  });

  it.each([
    "cron(0 3 * * ?)",
    "cron(0 3 * * ? * *)",
    "cron(0  3 * * ? *)",
    "cron( 0 3 * * ? *)",
    "cron(0\t3 * * ? *)",
    "cron()",
  ])("refuses %j, which does not hold six fields", (expression) => {
    expect(expressionProblems(expression)).toEqual([
      "it must hold six fields, with one space between each",
    ]);
  });

  it.each([
    ["cron(0/15 3 * * ? *)", "minutes", "0/15"],
    ["cron(0 3 ? * MON *)", "day of week", "MON"],
    ["cron(0 3 L * ? *)", "day of month", "L"],
    ["cron(0 3 15W * ? *)", "day of month", "15W"],
    ["cron(0 3 ? * 2#1 *)", "day of week", "2#1"],
    ["cron(0 3 * JAN ? *)", "month", "JAN"],
    ["cron(0 3 * * ? 2026/2)", "year", "2026/2"],
  ])("refuses %s, for what its %s field holds", (expression, field, value) => {
    expect(expressionProblems(expression)).toEqual([
      `its ${field} field, ${JSON.stringify(value)}, holds something other than digits, "*", "?", "," and "-"`,
    ]);
  });

  it.each([
    ["cron(60 3 * * ? *)", "its minutes field holds 60, outside 0 to 59"],
    ["cron(0 24 * * ? *)", "its hours field holds 24, outside 0 to 23"],
    ["cron(0 3 0 * ? *)", "its day of month field holds 0, outside 1 to 31"],
    ["cron(0 3 32 * ? *)", "its day of month field holds 32, outside 1 to 31"],
    ["cron(0 3 * 13 ? *)", "its month field holds 13, outside 1 to 12"],
    ["cron(0 3 ? * 0 *)", "its day of week field holds 0, outside 1 to 7"],
    ["cron(0 3 ? * 8 *)", "its day of week field holds 8, outside 1 to 7"],
    ["cron(0 3-25 * * ? *)", "its hours field holds 25, outside 0 to 23"],
  ])("refuses %s, for a number out of range", (expression, problem) => {
    expect(expressionProblems(expression)).toEqual([problem]);
  });

  it.each([
    [
      "cron(30-10 3 * * ? *)",
      'its minutes field holds "30-10", a range that runs backwards',
    ],
    [
      "cron(0 1-2-3 * * ? *)",
      'its hours field holds "1-2-3", which is not a number or a range of two',
    ],
    [
      "cron(0 3, * * ? *)",
      'its hours field holds "", which is not a number or a range of two',
    ],
    [
      "cron(0 *,3 * * ? *)",
      'its hours field holds "*", which is not a number or a range of two',
    ],
    ["cron(0 3 * * ? 2026)", 'its year field must be "*"'],
    [
      "cron(? 3 * * ? *)",
      'its minutes field cannot be "?", which only a day field takes',
    ],
    [
      "cron(0 3 * ? ? *)",
      'its month field cannot be "?", which only a day field takes',
    ],
  ])("refuses %s", (expression, problem) => {
    expect(expressionProblems(expression)).toEqual([problem]);
  });

  it.each(["cron(0 3 * * * *)", "cron(0 3 ? * ? *)", "cron(0 3 1 * 2 *)"])(
    "refuses %s, which sets both day fields or neither",
    (expression) => {
      expect(expressionProblems(expression)).toEqual([
        'exactly one of its day of month and day of week fields must be "?"',
      ]);
    },
  );

  it("reports every field's problem at once", () => {
    expect(expressionProblems("cron(61 25 * * * 2027)")).toEqual([
      "its minutes field holds 61, outside 0 to 59",
      "its hours field holds 25, outside 0 to 23",
      'its year field must be "*"',
      'exactly one of its day of month and day of week fields must be "?"',
    ]);
  });
});

describe("runsDaily", () => {
  it.each([
    ["once a day", "cron(0 3 * * ? *)"],
    ["every hour", "cron(0 * * * ? *)"],
    [
      "twice a day, with day of week left to day of month",
      "cron(0 3,15 ? * * *)",
    ],
  ])("is true for %s", (_label, expression) => {
    expect(runsDaily(expression)).toBe(true);
  });

  it.each([
    ["weekdays", "cron(0 3 ? * 2-6 *)"],
    ["the first of the month", "cron(0 3 1 * ? *)"],
    ["one month", "cron(0 3 * 1 ? *)"],
    ["something not an expression", "rate(1 day)"],
  ])("is false for %s", (_label, expression) => {
    expect(runsDaily(expression)).toBe(false);
  });
});
