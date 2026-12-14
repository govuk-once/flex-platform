import { access } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { ProblemsError } from "@repo/utils/problems-error";
import { sortedEntries } from "@repo/utils/sorted-entries";

import { scriptFile } from "./layout.ts";
import type { AnyGatewayConfig } from "./load-config.ts";

export class ScheduleScriptError extends ProblemsError {
  constructor(gatewayId: string, problems: readonly string[]) {
    super(
      `Gateway ${JSON.stringify(gatewayId)} schedules do not run their own scripts:`,
      problems,
    );
  }
}

async function exists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

// Whether each schedule runs the default export of its own module, `schedules/<name>.ts`. A
// schedule's entry point imports that module and not the configuration, so the function it
// bundles is the one the configuration declares only if the two are the same. Compared as the
// same function, not by reading the configuration's source, so however `run` is written, a
// schedule that would bundle anything else is refused.
//
// Run after checkGateway, which has held each name to letters and digits, so a name is safe in a
// path. The module is imported by its own URL, as the configuration's import reached it, so both
// are the one module Node has already evaluated, and the comparison holds.
export async function checkScheduleScripts(
  config: AnyGatewayConfig,
  gatewayDir: string,
): Promise<void> {
  // Each schedule is checked at once, and its problem, if any, reported in name order. A module
  // that throws as it is imported stops the run, as any other error does.
  const found = await Promise.all(
    sortedEntries(config.schedules ?? {}).map(async ([name, entry]) => {
      const file = scriptFile(name);
      const absolute = path.join(gatewayDir, file);
      const called = `schedule ${JSON.stringify(name)}`;
      if (!(await exists(absolute))) {
        return `${called} must have its script in ${file}`;
      }
      const module = (await import(pathToFileURL(absolute).href)) as {
        default?: unknown;
      };
      return module.default === undefined || module.default !== entry.run
        ? `${called} must run the default export of ${file}, and set it as run`
        : undefined;
    }),
  );
  const problems = found.filter((problem) => problem !== undefined);
  if (problems.length > 0) {
    throw new ScheduleScriptError(config.id, problems);
  }
}
