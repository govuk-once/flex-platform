import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { gatewayBundles, readScheduleBundles } from "./gateway-bundle.ts";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "schedules-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const ROTATE = {
  name: "rotate",
  description: "Changes the upstream password and API key",
  schedule: "cron(0 3 * * ? *)",
  timeoutSeconds: 60,
  secret: "read-write",
  daily: true,
};

async function manifest(value: unknown): Promise<void> {
  await writeFile(path.join(dir, "manifest.json"), JSON.stringify(value));
}

describe("gatewayBundles", () => {
  it("gives the gateway's bundle and its mock's, each from its own directory of the package's output", () => {
    const { gateway, mock } = gatewayBundles("udp");
    const generated = path.dirname(path.dirname(gateway));

    expect(path.basename(generated)).toBe(".gen");
    expect(gateway).toBe(path.join(generated, "runtime", "bundle.mjs"));
    expect(mock).toBe(path.join(generated, "mock", "bundle.mjs"));
  });
});

describe("readScheduleBundles", () => {
  it("gives each schedule in the manifest, with its bundle beside it", async () => {
    await manifest({ schedules: [ROTATE] });
    expect(readScheduleBundles(dir)).toEqual([
      { ...ROTATE, bundle: path.join(dir, "rotate", "bundle.mjs") },
    ]);
  });

  it("gives no schedules for a gateway with none", async () => {
    await manifest({ schedules: [] });
    expect(readScheduleBundles(dir)).toEqual([]);
  });

  it("refuses a gateway codegen hasn't run for, rather than reading it as one with no schedules", () => {
    expect(() => readScheduleBundles(dir)).toThrow(
      `There is no ${path.join(dir, "manifest.json")}. Run pnpm codegen first.`,
    );
  });

  it("refuses a manifest of another shape", async () => {
    await manifest([ROTATE]);
    expect(() => readScheduleBundles(dir)).toThrow(
      "isn't a manifest codegen would write",
    );
  });

  it.each([
    ["a name that isn't a schedule's", { name: "../rotate" }],
    ["access codegen doesn't write", { secret: "write" }],
    ["a timeout that isn't a number", { timeoutSeconds: "60" }],
    ["no daily", { daily: undefined }],
  ])("refuses a schedule with %s", async (_label, fields) => {
    await manifest({ schedules: [{ ...ROTATE, ...fields }] });
    expect(() => readScheduleBundles(dir)).toThrow(
      "holds a schedule codegen wouldn't write",
    );
  });
});
