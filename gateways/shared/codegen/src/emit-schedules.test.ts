import { describe, expect, it } from "vitest";

import { scheduleEntryModule, scheduleManifest } from "./emit-schedules.ts";
import type { AnyGatewayConfig } from "./load-config.ts";

const never = () => Promise.reject(new Error("test driver runs nothing"));

function gateway(schedules?: unknown): AnyGatewayConfig {
  return {
    id: "test",
    driver: {
      type: "stub",
      createExecutor: never,
      deriveSchemasModule: "file:///test-driver/derive.ts",
    },
    operations: {},
    ...(schedules === undefined ? {} : { schedules }),
  } as unknown as AnyGatewayConfig;
}

const run = () => Promise.resolve();

describe("scheduleManifest", () => {
  it("lists no schedules for a gateway with none", () => {
    expect(scheduleManifest(gateway())).toEqual({ schedules: [] });
    expect(scheduleManifest(gateway({}))).toEqual({ schedules: [] });
  });

  it("lists every schedule by name, with its timeout in seconds and its access in full", () => {
    const manifest = scheduleManifest(
      gateway({
        tidy: { description: "Tidies", schedule: "cron(0 3 * * ? *)", run },
        rotate: {
          description: "Rotates",
          schedule: "cron(0 4 ? * 2 *)",
          timeout: "15m",
          secret: "read-write",
          run,
        },
        check: {
          description: "Checks",
          schedule: "cron(30 * * * ? *)",
          timeout: "90s",
          secret: "read",
          run,
        },
      }),
    );

    expect(manifest.schedules).toEqual([
      {
        name: "check",
        description: "Checks",
        schedule: "cron(30 * * * ? *)",
        timeoutSeconds: 90,
        secret: "read",
        daily: true,
      },
      {
        name: "rotate",
        description: "Rotates",
        schedule: "cron(0 4 ? * 2 *)",
        timeoutSeconds: 900,
        secret: "read-write",
        daily: false,
      },
      {
        name: "tidy",
        description: "Tidies",
        schedule: "cron(0 3 * * ? *)",
        timeoutSeconds: 60,
        secret: "none",
        daily: true,
      },
    ]);
  });
});

describe("scheduleEntryModule", () => {
  const schedule = {
    name: "rotate",
    description: "Rotates",
    schedule: "cron(0 4 ? * 2 *)",
    timeoutSeconds: 60,
    daily: false,
  } as const;

  it("imports the schedule's script and the runtime, and never the configuration", () => {
    const entry = scheduleEntryModule("dvla", { ...schedule, secret: "none" });
    const imported = [...entry.matchAll(/from\s+"([^"]+)"/g)].map(
      (match) => match[1],
    );

    expect(imported).toEqual([
      "@repo/gateway-runtime/schedule",
      "../../../schedules/rotate.ts",
    ]);
    expect(entry).not.toContain("gateway.config");
  });

  it("writes the access in only where the entry grants some", () => {
    expect(
      scheduleEntryModule("dvla", { ...schedule, secret: "none" }),
    ).not.toMatch(/\bsecret:/);
    expect(
      scheduleEntryModule("dvla", { ...schedule, secret: "read-write" }),
    ).toContain('secret: "read-write"');
  });
});
