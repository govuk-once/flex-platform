#!/usr/bin/env node

import { fileURLToPath } from "node:url";

import { main } from "../build/cli.ts";

try {
  console.log(
    await main(process.argv.slice(2), {
      cwd: process.cwd(),
      handlerPath: fileURLToPath(new URL("lambda.js", import.meta.url)),
      builderPath: fileURLToPath(new URL("openapi.js", import.meta.url)),
    }),
  );
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));

  process.exitCode = 1;
}
