import { execFile as execFileCb } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { afterEach, describe, expect, it } from "vitest";

import { buildJwksInvalidationFunction } from "./build.ts";

const execFile = promisify(execFileCb);

const CONFIG = {
  distributionIdParameter: "/flex/cross-region/frontdoor/distribution-id",
};

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("buildJwksInvalidationFunction", () => {
  it("bakes in the config", () => {
    expect(buildJwksInvalidationFunction(CONFIG)).toContain(
      "/flex/cross-region/frontdoor/distribution-id",
    );
  });

  // As Lambda loads it: `index.js` alone, outside the workspace, so nothing it needs can be
  // resolved from the repository.
  it("loads with nothing beside it, and exports its handler", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "jwks-invalidation-"));
    directories.push(directory);
    writeFileSync(
      path.join(directory, "index.js"),
      buildJwksInvalidationFunction(CONFIG),
    );

    const { stdout } = await execFile(
      process.execPath,
      ["-e", 'process.stdout.write(typeof require("./index.js").handler)'],
      { cwd: directory, env: { AWS_REGION: "eu-west-2" } },
    );
    expect(stdout).toBe("function");
  });

  it("refuses to load without its region", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "jwks-invalidation-"));
    directories.push(directory);
    writeFileSync(
      path.join(directory, "index.js"),
      buildJwksInvalidationFunction(CONFIG),
    );

    await expect(
      execFile(process.execPath, ["-e", 'require("./index.js")'], {
        cwd: directory,
        env: {},
      }),
    ).rejects.toThrow("Environment variable AWS_REGION must be set");
  });

  it("refuses a config that names no parameter", () => {
    expect(() =>
      buildJwksInvalidationFunction({ distributionIdParameter: "" }),
    ).toThrow(
      "The JWKS invalidation function needs the parameter that holds the distribution's ID",
    );
  });
});
