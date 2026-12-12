import { execFile as execFileCb } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { afterEach, describe, expect, it } from "vitest";

import { POLICY } from "../../test/policy.ts";
import type { KeyRotationConfig } from "../function/types.ts";
import { buildKeyRotationFunction } from "./build.ts";

const execFile = promisify(execFileCb);

const CONFIG: KeyRotationConfig = {
  policy: POLICY,
  keyAlias: "alias/frontdoor-sandbox-example",
  privateKeysTable: "frontdoor-sandbox-example-private-keys",
  publicKeysTable: "frontdoor-sandbox-example-public-keys",
};

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("buildKeyRotationFunction", () => {
  it("bakes in the config, with its policy", () => {
    const code = buildKeyRotationFunction(CONFIG);

    expect(code).toContain("frontdoor-sandbox-example-public-keys");
    expect(code).toContain('purpose: "example-purpose"');
    expect(code).toContain('keyPairSpec: "ECC_NIST_EDWARDS25519"');
  });

  // As Lambda loads it: `index.js` alone, outside the workspace, so nothing it needs can be
  // resolved from the repository.
  it("loads with nothing beside it, and exports its handler", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "key-rotation-"));
    directories.push(directory);
    writeFileSync(
      path.join(directory, "index.js"),
      buildKeyRotationFunction(CONFIG),
    );

    const { stdout } = await execFile(
      process.execPath,
      ["-e", 'process.stdout.write(typeof require("./index.js").handler)'],
      { cwd: directory, env: { AWS_REGION: "eu-west-2" } },
    );
    expect(stdout).toBe("function");
  });

  it("refuses to load without its region", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "key-rotation-"));
    directories.push(directory);
    writeFileSync(
      path.join(directory, "index.js"),
      buildKeyRotationFunction(CONFIG),
    );

    await expect(
      execFile(process.execPath, ["-e", 'require("./index.js")'], {
        cwd: directory,
        env: {},
      }),
    ).rejects.toThrow("Environment variable AWS_REGION must be set");
  });

  it("refuses a policy with no purpose", () => {
    expect(() =>
      buildKeyRotationFunction({
        ...CONFIG,
        policy: { ...POLICY, purpose: "" },
      }),
    ).toThrow("A key policy needs a purpose to bind its keys to");
  });

  it.each(["periodMs", "minimumLeadMs", "retiredKeptMs", "revokedKeptMs"])(
    "refuses a policy whose %s isn't a whole number of milliseconds, a second or more",
    (name) => {
      for (const time of [0, 999, 1000.5, Number.NaN]) {
        expect(() =>
          buildKeyRotationFunction({
            ...CONFIG,
            policy: { ...POLICY, [name]: time },
          }),
        ).toThrow(
          `A key policy's ${name} is a whole number of milliseconds, a second or more`,
        );
      }
    },
  );
});
