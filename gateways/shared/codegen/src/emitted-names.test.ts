import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { emitContract } from "./emit-contract.ts";
import { emitEntry } from "./emit-entry.ts";
import { emitMock } from "./emit-mock.ts";
import {
  type ManifestSchedule,
  scheduleEntryModule,
} from "./emit-schedules.ts";
import type { AnyGatewayConfig } from "./load-config.ts";

// JSON.stringify leaves a line separator as it is, and one ends a JavaScript line comment. So an ID
// that held one would put what follows it into the generated code.
const ID = "udp\u2028globalThis.reached = true;//";

const SCHEDULE: ManifestSchedule = {
  name: "tidy",
  description: "Tidies up",
  schedule: "cron(0 3 * * ? *)",
  timeoutSeconds: 60,
  secret: "none",
  daily: true,
};

let outDir: string;

beforeEach(async () => {
  outDir = await mkdtemp(path.join(tmpdir(), "emitted-names-"));
});

afterEach(async () => {
  await rm(outDir, { recursive: true, force: true });
});

describe("a gateway's ID in generated code", () => {
  it.each([
    ["entry point", () => emitEntry(ID, outDir)],
    ["call contract", () => emitContract(ID, { operations: {} }, outDir)],
    [
      "mock",
      () =>
        emitMock(
          { id: ID, operations: {} } as unknown as AnyGatewayConfig,
          {},
          outDir,
        ),
    ],
  ])("is refused by the %s, which writes nothing", async (_what, emit) => {
    await expect(emit()).rejects.toThrow(/The gateway id .* must be/s);
    expect(await readdir(outDir)).toEqual([]);
  });

  it("is refused by a schedule's entry point, as the schedule's name is", () => {
    expect(() => scheduleEntryModule(ID, SCHEDULE)).toThrow(
      /The gateway id .* must be/s,
    );
    expect(() => scheduleEntryModule("udp", { ...SCHEDULE, name: ID })).toThrow(
      /The schedule name .* must be/s,
    );
  });
});
