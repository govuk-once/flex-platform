import fs from "node:fs";
import path from "node:path";

import { ESLint, type Linter } from "eslint";
import { describe, expect, it } from "vitest";

import { findUpSync } from "./find-up.ts";
import { infraConstructs, sectionInfra } from "./infra.ts";
import { service } from "./service.ts";

const ROOT = path.dirname(findUpSync("pnpm-workspace.yaml"));

function packagesAt(pattern: string): string[] {
  return fs
    .globSync(`${pattern}/package.json`, { cwd: ROOT })
    .map(path.dirname);
}

interface Manifest {
  name: string;
  scripts?: Record<string, string>;
}

function manifestOf(directory: string): Manifest {
  return JSON.parse(
    fs.readFileSync(path.join(ROOT, directory, "package.json"), "utf8"),
  ) as Manifest;
}

// What holds a file of the package to its boundary, under the package's own config or a preset.
async function boundary(
  directory: string,
  file: string,
  preset?: Linter.Config[],
): Promise<unknown> {
  const eslint = new ESLint({
    cwd: path.join(ROOT, directory),
    ...(preset && { overrideConfigFile: true, overrideConfig: preset }),
  });
  const config = await eslint.calculateConfigForFile(file);
  return {
    imports: config?.rules?.["no-restricted-imports"],
    globals: config?.rules?.["no-restricted-globals"],
    infra: config?.rules?.["infra/one-way-imports"],
    noInlineConfig: config?.linterOptions?.noInlineConfig,
  };
}

describe("a gateway's package", () => {
  const gateways = packagesAt("gateways/services/*");

  it("is found", () => {
    expect(gateways).toContain("gateways/services/udp");
  });

  it.each(gateways)("%s uses the service preset", async (directory) => {
    const file = "gateway.config.ts";
    const expected = await boundary(directory, file, service);

    expect(expected).toMatchObject({ noInlineConfig: true });
    expect(await boundary(directory, file)).toEqual(expected);
  });

  // A script that names its files misses a handler or a schedule's script written elsewhere.
  it.each(gateways)("%s lints all of its files", (directory) => {
    expect(manifestOf(directory).scripts?.["lint"]).toBe("eslint .");
  });
});

describe("code that loads a configuration or derives its schemas", () => {
  // What the rules refuse, without the message each package words.
  const refused = async (
    directory: string,
    file: string,
    preset?: Linter.Config[],
  ) =>
    JSON.parse(
      JSON.stringify(
        await boundary(directory, file, preset),
        (key, value: unknown) =>
          key === "message" || key === "noInlineConfig" ? undefined : value,
      ),
    ) as unknown;

  it.each([
    ["gateways/drivers/openapi-rest", "src/index.ts"],
    ["gateways/drivers/openapi-rest", "src/config/definition.ts"],
    ["gateways/drivers/openapi-rest", "src/derive/index.ts"],
    ["gateways/shared/codegen", "src/derive-module.ts"],
  ])(
    "%s holds %s to the service preset's network rules",
    async (directory, file) => {
      expect(await refused(directory, file)).toEqual(
        await refused(directory, file, service),
      );
    },
  );
});

describe("an infrastructure package", () => {
  const sections = packagesAt("*/infra");

  it("is found", () => {
    expect(sections).toContain("frontdoor/infra");
  });

  it.each(sections)("%s uses its own section's preset", async (directory) => {
    const section = /^@repo\/(.+)-infra$/.exec(manifestOf(directory).name)?.[1];
    const file = "src/index.ts";
    const expected = await boundary(
      directory,
      file,
      sectionInfra(section ?? ""),
    );

    expect(section).toBeDefined();
    expect(expected).toMatchObject({
      infra: [2, expect.anything()],
      noInlineConfig: true,
    });
    expect(await boundary(directory, file)).toEqual(expected);
  });

  it("infra/constructs uses the base layer's preset", async () => {
    const file = "src/index.ts";
    const expected = await boundary("infra/constructs", file, infraConstructs);

    expect(expected).toMatchObject({ infra: [2, expect.anything()] });
    expect(await boundary("infra/constructs", file)).toEqual(expected);
  });
});
