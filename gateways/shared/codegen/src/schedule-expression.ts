// When a schedule runs, as EventBridge Scheduler's cron expression, in a subset: six fields of
// numbers, lists and ranges, with `*` and `?`. Steps, names such as MON, and `L`, `W` and `#` are
// left out, and so are `rate(...)` and `at(...)`, so that anything can work out the next run from
// the expression alone. Scheduler reads an expression with no timezone as UTC.

interface Field {
  readonly name: string;
  // The numbers it takes. A field with none takes `*` alone.
  readonly range?: readonly [min: number, max: number];
  // Whether it takes `?`: one of the two day fields is always left to the other.
  readonly day?: true;
}

const FIELDS: readonly Field[] = [
  { name: "minutes", range: [0, 59] },
  { name: "hours", range: [0, 23] },
  { name: "day of month", range: [1, 31], day: true },
  { name: "month", range: [1, 12] },
  { name: "day of week", range: [1, 7], day: true },
  { name: "year" },
];

const EXPRESSION = /^cron\(([^()]*)\)$/;
const ACCEPTED_CHARACTERS = /^[\d*?,-]+$/;
const NUMBER_OR_RANGE = /^(\d+)(?:-(\d+))?$/;

function itemProblems(field: Field, item: string): string[] {
  const [min, max] = field.range ?? [0, 0];
  const match = NUMBER_OR_RANGE.exec(item);
  if (match === null) {
    return [
      `its ${field.name} field holds ${JSON.stringify(item)}, which is not a number or a range of two`,
    ];
  }
  const numbers = [match[1], match[2]]
    .filter((digits) => digits !== undefined)
    .map(Number);
  const problems = numbers
    .filter((value) => value < min || value > max)
    .map(
      (value) =>
        `its ${field.name} field holds ${String(value)}, outside ${String(min)} to ${String(max)}`,
    );
  const [from = 0, to = from] = numbers;
  if (problems.length === 0 && from > to) {
    problems.push(
      `its ${field.name} field holds ${JSON.stringify(item)}, a range that runs backwards`,
    );
  }
  return problems;
}

function fieldProblems(field: Field, value: string): string[] {
  if (!ACCEPTED_CHARACTERS.test(value)) {
    return [
      `its ${field.name} field, ${JSON.stringify(value)}, holds something other than digits, "*", "?", "," and "-"`,
    ];
  }
  if (field.range === undefined) {
    return value === "*" ? [] : [`its ${field.name} field must be "*"`];
  }
  if (value === "*") return [];
  if (value === "?") {
    return field.day === true
      ? []
      : [`its ${field.name} field cannot be "?", which only a day field takes`];
  }
  return value.split(",").flatMap((item) => itemProblems(field, item));
}

/** What stops an expression being one a schedule accepts. Empty when nothing does. */
export function expressionProblems(expression: string): string[] {
  const inner = EXPRESSION.exec(expression)?.[1];
  if (inner === undefined) {
    return [
      "it must be cron(minutes hours day-of-month month day-of-week year): rate(...) and at(...) are not accepted",
    ];
  }
  const values = inner.split(" ");
  if (values.length !== FIELDS.length || values.includes("")) {
    return ["it must hold six fields, with one space between each"];
  }

  const problems = FIELDS.flatMap((field, index) =>
    fieldProblems(field, values[index] ?? ""),
  );
  // Scheduler refuses an expression that sets both day fields, or neither.
  const unset = FIELDS.filter(
    (field, index) => field.day === true && values[index] === "?",
  );
  if (unset.length !== 1) {
    problems.push(
      'exactly one of its day of month and day of week fields must be "?"',
    );
  }
  return problems;
}

// Whether an accepted expression runs at least once every day: neither day field, the month nor
// the year picks some days out. The manifest carries it, so its reader never parses an
// expression.
export function runsDaily(expression: string): boolean {
  const fields = EXPRESSION.exec(expression)?.[1]?.split(" ") ?? [];
  return (
    fields.length === FIELDS.length &&
    fields.slice(2).every((field) => field === "*" || field === "?")
  );
}
