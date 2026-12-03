#!/usr/bin/env node
// Registers tsx before loading the CLI, as the other commands do. Everything the command does is
// in src/fixtures-cli.ts; what is here is the process: its working directory, its arguments and
// its exit code, which is a failure when a fixture it wrote does not hold up, as well as for an
// error.
import "tsx";

const { printableText } = await import("@repo/utils/printable-text");
const { main } = await import("../src/fixtures-cli.ts");

try {
  if (!(await main(process.cwd(), process.argv.slice(2)))) process.exit(1);
} catch (error) {
  console.error(
    printableText(error instanceof Error ? error.message : String(error)),
  );
  process.exit(1);
}
