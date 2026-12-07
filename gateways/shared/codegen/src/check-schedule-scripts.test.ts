import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, assert, beforeEach, describe, expect, it } from "vitest";

import {
  checkScheduleScripts,
  ScheduleScriptError,
} from "./check-schedule-scripts.ts";
import type { AnyGatewayConfig } from "./load-config.ts";

const never = () => Promise.reject(new Error("test driver runs nothing"));

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "schedule-scripts-"));
  await mkdir(path.join(dir, "schedules"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function gateway(schedules: Record<string, unknown>): AnyGatewayConfig {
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

const entry = (run: unknown) => ({
  description: "Tidies up",
  schedule: "cron(0 3 * * ? *)",
  run,
});

// A script module in the gateway, and what it exports, imported as the configuration would.
async function script(name: string, source: string): Promise<unknown> {
  const file = path.join(dir, "schedules", `${name}.ts`);
  await writeFile(file, source);
  const module = (await import(pathToFileURL(file).href)) as {
    default?: unknown;
  };
  return module.default;
}

async function problems(config: AnyGatewayConfig): Promise<readonly string[]> {
  const err = await checkScheduleScripts(config, dir).then(
    () => new Error("did not reject"),
    (e: unknown) => e,
  );
  assert.instanceOf(err, ScheduleScriptError);
  return err.problems;
}

describe("checkScheduleScripts", () => {
  it("accepts a gateway with no schedules", async () => {
    await expect(
      checkScheduleScripts(gateway({}), dir),
    ).resolves.toBeUndefined();
  });

  it("accepts a schedule that runs the default export of its own module", async () => {
    const run = await script(
      "tidy",
      "export default () => Promise.resolve();\n",
    );
    await expect(
      checkScheduleScripts(gateway({ tidy: entry(run) }), dir),
    ).resolves.toBeUndefined();
  });

  it("refuses a schedule with no module of its own", async () => {
    expect(
      await problems(gateway({ tidy: entry(() => Promise.resolve()) })),
    ).toEqual(['schedule "tidy" must have its script in schedules/tidy.ts']);
  });

  it("refuses a schedule that runs anything but its module's default export", async () => {
    await script("tidy", "export default () => Promise.resolve();\n");
    expect(
      await problems(gateway({ tidy: entry(() => Promise.resolve()) })),
    ).toEqual([
      'schedule "tidy" must run the default export of schedules/tidy.ts, and set it as run',
    ]);
  });

  it("refuses a module with no default export", async () => {
    await script("tidy", "export const tidy = () => Promise.resolve();\n");
    expect(await problems(gateway({ tidy: entry(undefined) }))).toEqual([
      'schedule "tidy" must run the default export of schedules/tidy.ts, and set it as run',
    ]);
  });

  it("reports every schedule's problem at once, by name", async () => {
    expect(
      await problems(
        gateway({
          rotate: entry(() => Promise.resolve()),
          check: entry(() => Promise.resolve()),
        }),
      ),
    ).toEqual([
      'schedule "check" must have its script in schedules/check.ts',
      'schedule "rotate" must have its script in schedules/rotate.ts',
    ]);
  });
});
