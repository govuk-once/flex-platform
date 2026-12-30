import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import esbuild from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { bundleEntry, emitEntry } from "./emit-entry.ts";
import { BUNDLE_MODULE, ENTRY_MODULE, VALIDATORS_DIR } from "./layout.ts";

let tmp: string;
let entry: string;

beforeAll(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), "emit-entry-"));
  await emitEntry("udp", tmp);
  entry = await readFile(path.join(tmp, ENTRY_MODULE), "utf-8");
});

afterAll(async () => {
  await rm(tmp, { recursive: true, force: true });
});

describe("emitted entry point", () => {
  it("writes one module and nothing else", async () => {
    expect(await readdir(tmp)).toEqual([ENTRY_MODULE]);
  });

  it("carries a do-not-edit header naming the gateway", () => {
    expect(entry.startsWith("// GENERATED FILE.")).toBe(true);
    expect(entry).toContain('gateway "udp"');
  });

  it("wires the configuration, the validators, the driver's executor and the caller token's verifier", () => {
    expect(entry).toMatch(
      /import \{\s*createHandler,\s*createLogger,\s*createStartupLog,\s*createStartupLogger,\s*logCacheLoadsTo,\s*readCallerTokenVerifier,\s*readEnvironment,\s*readUpstreamOptions,\s*verifyingMockChoice,\s*\} from "@repo\/gateway-runtime";/,
    );
    expect(entry).toContain('import config from "../../gateway.config.ts";');
    expect(entry).toContain(
      `import { meta, validators } from "./${VALIDATORS_DIR}/index.js";`,
    );
    expect(entry).toMatch(
      /logCacheLoadsTo\(startup, \(\) =>\s*config\.driver\.createExecutor\(config, \{\s*\.\.\.readUpstreamOptions\(\),\s*log: createStartupLog\(startup\),\s*\}\),?\s*\)/,
    );
    expect(entry).toMatch(
      /createHandler\(config, \{\s*validators,\s*meta,\s*execute,(?:\s*\/\/[^\n]*)*\s*verifyCallerToken: verifyingMockChoice\(\s*readCallerTokenVerifier\(\),\s*config\.id,\s*"gateway",?\s*\),\s*logger: createLogger\(config\.id, environment\),?\s*\}\)/,
    );
  });

  it("names no driver or transport", () => {
    // The driver arrives as part of the configuration, so one entry point suits every gateway.
    expect(entry).not.toMatch(/openapi|http|fetch/i);
  });

  it("builds the handler as the module loads, not per invocation", () => {
    // The environment is read and the secret retrieved during initialisation; an invocation
    // supplies its deadline, what the caller sent beside the event, and Lambda's IDs.
    expect(entry).toContain(
      "const { environment, functionVersion } = readEnvironment();",
    );
    expect(entry).toMatch(
      /const startup = createStartupLogger\(config\.id, \{\s*environment,\s*functionVersion,?\s*\}\);/,
    );
    expect(entry).toContain("const execute = await logCacheLoadsTo(startup");
    expect(entry).toContain("context.getRemainingTimeInMillis()");
    expect(entry).toMatch(/export const handler = \(event, context\) =>/);
    expect(entry).toContain("clientContext: context.clientContext,");
    expect(entry).toContain("lambdaRequestId: context.awsRequestId,");
    expect(entry).toContain("functionVersion: context.functionVersion,");
  });

  it("exports the handler and nothing else", () => {
    // The platform calls the handler; a gateway has no other caller.
    expect([...entry.matchAll(/^export\b/gm)]).toHaveLength(1);
  });

  it("emits a module esbuild accepts for the deployed target", async () => {
    const built = await esbuild.transform(entry, {
      loader: "js",
      format: "esm",
      platform: "node",
      target: "node26",
    });
    expect(built.warnings).toEqual([]);
  });
});

describe("bundleEntry", () => {
  it("leaves out each module it is told to, as one with an undefined default", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "leave-out-"));
    try {
      await writeFile(
        path.join(dir, "left.ts"),
        'export default () => "SYNTHETIC_LEFT_OUT";\n',
      );
      await writeFile(
        path.join(dir, ENTRY_MODULE),
        'import left from "./left.ts";\nexport const handler = () => left;\n',
      );
      await bundleEntry(dir, { leaveOut: [path.join(dir, "left.ts")] });
      const bundle = await readFile(path.join(dir, BUNDLE_MODULE), "utf-8");
      expect(bundle).not.toContain("SYNTHETIC_LEFT_OUT");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("fails a module that imports anything but the default from one it leaves out", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "leave-out-"));
    try {
      await writeFile(
        path.join(dir, "left.ts"),
        "export const helper = () => 1;\nexport default () => 2;\n",
      );
      await writeFile(
        path.join(dir, ENTRY_MODULE),
        'import { helper } from "./left.ts";\nexport const handler = helper;\n',
      );
      await expect(
        bundleEntry(dir, { leaveOut: [path.join(dir, "left.ts")] }),
      ).rejects.toThrow(/No matching export/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ["the module that derives", "derive/index.ts", "index.ts"],
    ["a helper beside an index that derives", "derive/index.ts", "parse.ts"],
    ["a deriving module that is a file of its own", "derive/own.ts", "own.ts"],
  ])("fails when anything imports %s", async (_, derive, imported) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "refuse-derive-"));
    try {
      await mkdir(path.join(dir, "derive"));
      for (const name of ["index.ts", "parse.ts", "own.ts"]) {
        await writeFile(
          path.join(dir, "derive", name),
          "export default () => 1;\n",
        );
      }
      // Dynamically, since the bundler follows that too.
      await writeFile(
        path.join(dir, ENTRY_MODULE),
        `export const handler = () => import("./derive/${imported}");\n`,
      );
      await expect(
        bundleEntry(dir, {
          derive: pathToFileURL(path.join(dir, derive)).href,
        }),
      ).rejects.toThrow("derives the driver's schemas");
      await expect(readdir(dir)).resolves.not.toContain(BUNDLE_MODULE);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("bundles what is beside a deriving module that is a file of its own", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "refuse-derive-"));
    try {
      await writeFile(path.join(dir, "derive.ts"), "export default 1;\n");
      await writeFile(path.join(dir, "beside.ts"), "export default 2;\n");
      await writeFile(
        path.join(dir, ENTRY_MODULE),
        'import beside from "./beside.ts";\nexport const handler = () => beside;\n',
      );
      await bundleEntry(dir, {
        derive: pathToFileURL(path.join(dir, "derive.ts")).href,
      });
      await expect(readdir(dir)).resolves.toContain(BUNDLE_MODULE);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("fails when the entry point's imports do not resolve", async () => {
    // The gateway a bundle is built from is what makes its imports resolvable; a temporary
    // directory has neither the configuration nor the runtime. Bundling at generation is what
    // turns that into a failure the author sees rather than a deployment that does not start.
    await expect(bundleEntry(tmp)).rejects.toThrow(/Could not resolve/);
  });
});
