import { execFile as execFileCb } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { main } from "./cli.ts";
import {
  CLIENT_DIR,
  CLIENT_ENTRY_MODULE,
  CLIENT_MOCK_MODULE,
  CONTRACT_MODULE,
  FIXTURES_DIR,
  GENERATED_DIR,
  MOCK_DIR,
  PACKAGE_DIR,
  RUNTIME_DIR,
  SCHEDULES_DIR,
  SCHEMAS_DIR,
  VALIDATORS_DIR,
} from "./layout.ts";
import { versionText } from "./schema-store.ts";

// The command as a gateway package runs it, against a gateway written for the test.

// The test's versions are its own data; this derivation answers with the latest of them.
const DERIVE_LATEST = new URL("../test/derive-latest.ts", import.meta.url).href;

const CONFIG = `
export default {
  id: "cli",
  driver: {
    type: "stub",
    createExecutor: () => Promise.reject(new Error("no executor")),
    deriveSchemasModule: ${JSON.stringify(DERIVE_LATEST)},
  },
  operations: { ping: {} },
};
`;

// The schemas, as the one version a gateway starts with. A case describes the change it needs
// and gets the version as it would be written.
const pingSchemas = (operation = "ping", required: unknown = ["id"]): string =>
  versionText({
    operations: {
      [operation]: {
        input: {
          type: "object",
          properties: { id: { type: "string" } },
          required,
        },
        outcomes: { ok: { type: "object" } },
      },
    },
  });

const SCHEMAS = pingSchemas();

const execFile = promisify(execFileCb);

let gatewayDir: string;

async function writeGateway(schemas: string): Promise<void> {
  await writeFile(path.join(gatewayDir, "gateway.config.ts"), CONFIG);
  await mkdir(path.join(gatewayDir, SCHEMAS_DIR), { recursive: true });
  await writeFile(path.join(gatewayDir, SCHEMAS_DIR, "0001.json"), schemas);
  await mkdir(path.join(gatewayDir, FIXTURES_DIR), { recursive: true });
  await writeFile(
    path.join(gatewayDir, FIXTURES_DIR, "ping.json"),
    JSON.stringify({ default: { outcome: "ok", data: {} } }),
  );
}

beforeEach(async () => {
  // Under this package rather than the system temp directory: a gateway configuration imports
  // @repo/gateway-config, which resolves from here, and node_modules is ignored by git.
  gatewayDir = await mkdtemp(
    path.join(import.meta.dirname, "..", "node_modules", ".gateway-"),
  );
});

afterEach(async () => {
  await rm(gatewayDir, { recursive: true, force: true });
});

describe("main", () => {
  it("refuses a schema that is not a schema before reading it against the configuration", async () => {
    // `required` is an array of strings. Written as anything else the schema is invalid, and
    // saying so is more use than the disagreement a checker would derive from it.
    await writeGateway(pingSchemas("pong", "id"));

    await expect(main(gatewayDir)).rejects.toThrow(
      /Invalid schema for input of operation "pong"/,
    );
    await expect(
      readdir(path.join(gatewayDir, GENERATED_DIR)),
    ).rejects.toThrow();
  });
});

// The command as a deployment runs it: the bin script, in a process of its own. It registers
// tsx, calls main, and turns a failure into a diagnostic and an exit code; none of that is
// reachable from this process.
describe("gateway-codegen", () => {
  const bin = path.join(import.meta.dirname, "..", "bin", "gateway-codegen.js");

  it("generates for the gateway it is run in", async () => {
    await writeGateway(SCHEMAS);

    const { stdout, stderr } = await execFile(process.execPath, [bin], {
      cwd: gatewayDir,
    });

    expect(stderr).toBe("");
    expect(stdout).toBe("");
    const gen = path.join(gatewayDir, GENERATED_DIR);
    expect((await readdir(gen)).toSorted()).toEqual(
      [CLIENT_DIR, MOCK_DIR, RUNTIME_DIR, SCHEDULES_DIR].toSorted(),
    );
    expect(
      (await readdir(path.join(gen, RUNTIME_DIR, VALIDATORS_DIR))).toSorted(),
    ).toEqual(["index.js", "schemas.js"]);
    expect((await readdir(path.join(gen, CLIENT_DIR))).toSorted()).toEqual(
      [
        CLIENT_ENTRY_MODULE,
        CLIENT_MOCK_MODULE,
        CONTRACT_MODULE,
        PACKAGE_DIR,
      ].toSorted(),
    );
  }, 60_000);

  it("reports why it stopped and exits non-zero", async () => {
    await writeGateway(pingSchemas("pong"));

    const failure: { code?: number; stderr?: string } = await execFile(
      process.execPath,
      [bin],
      { cwd: gatewayDir },
    ).catch((error: unknown) => error as { code: number; stderr: string });

    expect(failure.code).toBe(1);
    expect(failure.stderr).toContain('operation "ping" has no schemas');
    // Nothing was written, and the message is the whole of the output.
    await expect(
      readdir(path.join(gatewayDir, GENERATED_DIR)),
    ).rejects.toThrow();
  }, 60_000);
});
