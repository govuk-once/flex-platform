import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

import { SCHEDULE_NAME } from "@repo/gateway-core";
import { isRecord } from "@repo/utils/is-record";

const require = createRequire(import.meta.url);

// The package of a gateway config deploys, `@repo/gateway-service-<id>`. The app depends on every
// gateway package config may deploy, which is how the synth waits on their codegen. A gateway it
// doesn't depend on can't be found.
function gatewayPackage(gatewayId: string): string {
  const name = `@repo/gateway-service-${gatewayId}`;
  try {
    return dirname(require.resolve(`${name}/package.json`));
  } catch (error) {
    throw new Error(
      `The ${gatewayId} gateway's package, ${name}, isn't a dependency of @repo/infra-app. Add it there to deploy the gateway.`,
      { cause: error },
    );
  }
}

/** The bundles codegen writes for a gateway: its own, and its mock's. */
export interface GatewayBundles {
  readonly gateway: string;
  readonly mock: string;
}

/** The bundles codegen writes for a gateway, in its package. */
export function gatewayBundles(gatewayId: string): GatewayBundles {
  const generated = join(gatewayPackage(gatewayId), ".gen");
  return {
    gateway: join(generated, "runtime", "bundle.mjs"),
    mock: join(generated, "mock", "bundle.mjs"),
  };
}

/** One of a gateway's schedules, as codegen wrote it in the manifest, and its bundle. */
export interface ScheduleBundle {
  readonly name: string;
  readonly description: string;
  readonly schedule: string;
  readonly timeoutSeconds: number;
  readonly secret: "none" | "read" | "read-write";
  readonly daily: boolean;
  /** `.gen/schedules/<name>/bundle.mjs` in the gateway's package. */
  readonly bundle: string;
}

const ACCESS: ReadonlySet<unknown> = new Set(["none", "read", "read-write"]);

function isAccess(value: unknown): value is ScheduleBundle["secret"] {
  return ACCESS.has(value);
}

// The manifest is generated, but read by the app before anything else checks it, so its shape is
// checked here: a schedule deployed from a manifest of another shape would be deployed wrongly.
function manifestSchedule(
  value: unknown,
  schedulesDir: string,
): ScheduleBundle {
  if (
    !isRecord(value) ||
    typeof value.name !== "string" ||
    // It names a directory, so it is held to the rule before it is joined to a path.
    !SCHEDULE_NAME.test(value.name) ||
    typeof value.description !== "string" ||
    typeof value.schedule !== "string" ||
    typeof value.timeoutSeconds !== "number" ||
    !isAccess(value.secret) ||
    typeof value.daily !== "boolean"
  ) {
    throw new Error(
      `${join(schedulesDir, "manifest.json")} holds a schedule codegen wouldn't write. Run pnpm codegen again.`,
    );
  }
  return {
    name: value.name,
    description: value.description,
    schedule: value.schedule,
    timeoutSeconds: value.timeoutSeconds,
    secret: value.secret,
    daily: value.daily,
    bundle: join(schedulesDir, value.name, "bundle.mjs"),
  };
}

/**
 * Each schedule in the manifest codegen writes in a gateway's `.gen/schedules/`, by name, with the
 * path of its bundle. Codegen writes the manifest for every gateway, so a missing one means codegen
 * hasn't run, not that the gateway has no schedules.
 */
export function readScheduleBundles(
  schedulesDir: string,
): readonly ScheduleBundle[] {
  const file = join(schedulesDir, "manifest.json");
  if (!existsSync(file)) {
    throw new Error(`There is no ${file}. Run pnpm codegen first.`);
  }
  const manifest: unknown = JSON.parse(readFileSync(file, "utf-8"));
  if (!isRecord(manifest) || !Array.isArray(manifest.schedules)) {
    throw new Error(
      `${file} isn't a manifest codegen would write. Run pnpm codegen again.`,
    );
  }
  return manifest.schedules.map((value: unknown) =>
    manifestSchedule(value, schedulesDir),
  );
}

/** A gateway's schedules, from the manifest codegen writes in its package. */
export function gatewaySchedules(gatewayId: string): readonly ScheduleBundle[] {
  return readScheduleBundles(
    join(gatewayPackage(gatewayId), ".gen", "schedules"),
  );
}
