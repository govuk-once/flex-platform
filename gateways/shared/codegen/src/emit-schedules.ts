import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { assertGatewayId, assertScheduleName } from "@repo/gateway-core";
import { parseDuration } from "@repo/utils/parse-duration";
import { sortedEntries } from "@repo/utils/sorted-entries";

import { bundleEntry } from "./emit-entry.ts";
import { ENTRY_MODULE, MANIFEST_FILE, scriptModule } from "./layout.ts";
import type { AnyGatewayConfig } from "./load-config.ts";
import { formatSource, writeGenerated } from "./output.ts";
import { runsDaily } from "./schedule-expression.ts";

// How long a run may take when its entry doesn't say.
const DEFAULT_TIMEOUT = "60s";

// One schedule, with every default applied, so whatever reads the manifest takes values and
// applies none of a configuration's rules.
export interface ManifestSchedule {
  readonly name: string;
  readonly description: string;
  readonly schedule: string;
  readonly timeoutSeconds: number;
  readonly secret: "none" | "read" | "read-write";
  // Runs at least once every day, so a day with no run is a missed one.
  readonly daily: boolean;
}

export interface ScheduleManifest {
  readonly schedules: readonly ManifestSchedule[];
}

// Read after checkGateway, which has held every entry to its rules.
export function scheduleManifest(config: AnyGatewayConfig): ScheduleManifest {
  const schedules = config.schedules ?? {};
  return {
    schedules: sortedEntries(schedules).map(([name, entry]) => ({
      name,
      description: entry.description,
      schedule: entry.schedule,
      timeoutSeconds: parseDuration(entry.timeout ?? DEFAULT_TIMEOUT) / 1_000,
      secret: entry.secret ?? "none",
      daily: runsDaily(entry.schedule),
    })),
  };
}

// A schedule's entry point. It imports the schedule's script alone, never the configuration, so
// the gateway's driver and its operations' handlers stay out of the bundle. What it needs of the
// configuration, codegen writes in, through JSON.stringify.
export function scheduleEntryModule(
  gatewayId: string,
  schedule: ManifestSchedule,
): string {
  assertGatewayId(gatewayId);
  assertScheduleName(schedule.name);
  return `
// Entry point for schedule ${JSON.stringify(schedule.name)} of gateway ${JSON.stringify(gatewayId)}.
// The platform calls the handler; nothing else is exported.
import { createScheduleHandler } from "@repo/gateway-runtime/schedule";
import run from ${JSON.stringify(scriptModule(schedule.name))};

// Built while this module loads, so a schedule with no target or environment, or without a secret
// it is granted, stops the function as it starts. FLEX_SCHEDULE_TARGET, FLEX_ENVIRONMENT and, where
// the schedule has access, FLEX_UPSTREAM_SECRET_ARN are read here and nowhere else.
export const handler = createScheduleHandler({
  ${[
    `gatewayId: ${JSON.stringify(gatewayId)}`,
    `name: ${JSON.stringify(schedule.name)}`,
    ...(schedule.secret === "none"
      ? []
      : [`secret: ${JSON.stringify(schedule.secret)}`]),
    "run",
  ].join(",\n  ")},
});
`;
}

// Writes the manifest, then each schedule's entry point and bundle, each in a directory named for
// it. The manifest is written when there are no schedules too, so a reader can tell a gateway with
// none from one codegen hasn't run for.
export async function emitSchedules(
  config: AnyGatewayConfig,
  schedulesDir: string,
): Promise<void> {
  const manifest = scheduleManifest(config);
  await mkdir(schedulesDir, { recursive: true });
  // JSON, which holds no comment, so it carries no header.
  await writeFile(
    path.join(schedulesDir, MANIFEST_FILE),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  // Each schedule writes to its own directory, so they are written and bundled at once. Every one
  // settles before a failure is passed on, so nothing of this run is still writing once it has
  // failed, and a run after it in the same process starts from what this one left.
  const results = await Promise.allSettled(
    manifest.schedules.map(async (schedule) => {
      const dir = path.join(schedulesDir, schedule.name);
      await writeGenerated(
        dir,
        ENTRY_MODULE,
        await formatSource(scheduleEntryModule(config.id, schedule), "babel"),
      );
      await bundleEntry(dir, { derive: config.driver.deriveSchemasModule });
    }),
  );
  const failed = results.find((result) => result.status === "rejected");
  if (failed !== undefined) throw failed.reason;
}
