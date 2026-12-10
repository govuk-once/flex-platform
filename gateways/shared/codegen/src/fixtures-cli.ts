import { parseArgs } from "node:util";

import { formatFixturesReport, writeFixtures } from "./write-fixtures.ts";

// What the command does in a gateway package: write a fixture for each operation of the gateway in
// the given directory that has none, or again for each `--operation` named, and say what it
// wrote. Answers whether every fixture written holds up against its schema; the process is the
// bin script's, and the exit code with it.
export async function main(
  gatewayDir: string = process.cwd(),
  args: readonly string[] = [],
  print: (text: string) => void = console.log,
): Promise<boolean> {
  const { values } = parseArgs({
    args: [...args],
    options: { operation: { type: "string", multiple: true } },
    strict: true,
    allowPositionals: false,
  });
  const report = await writeFixtures(gatewayDir, {
    operations: values.operation ?? [],
  });
  print(formatFixturesReport(report));
  return report.written.every((fixture) => fixture.invalid === undefined);
}
