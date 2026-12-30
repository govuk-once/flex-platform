import { Linter } from "eslint";
import tseslint from "typescript-eslint";
import { describe, expect, it } from "vitest";

import { infraConstructs, sectionInfra } from "./infra.ts";

const RULE = "infra/one-way-imports";

// The import rule alone: the presets' last entry. The rest is the base config, which needs a
// TypeScript project to run.
function refusals(
  preset: readonly Linter.Config[],
  code: string,
  filename = "src/example.ts",
): string[] {
  const linter = new Linter({ configType: "flat" });
  const config = preset.at(-1);
  if (config === undefined) throw new Error("The preset is empty");
  const languageOptions = {
    parser: tseslint.parser as Linter.Parser,
  };
  return linter
    .verify(code, [{ ...config, languageOptions }], filename)
    .map((message) => message.ruleId ?? message.message);
}

const restrictedImports = (
  preset: readonly Linter.Config[],
  source: string,
  filename?: string,
) => refusals(preset, `import { x } from "${source}";\n`, filename);

describe("infraConstructs", () => {
  it.each([["@repo/utils/sorted-names"], ["aws-cdk-lib"], ["./bucket.ts"]])(
    "allows %s",
    (source) => {
      expect(restrictedImports(infraConstructs, source)).toEqual([]);
    },
  );

  it.each([
    ["@repo/infra-app"],
    ["@repo/frontdoor-infra"],
    ["@repo/gateway-runtime"],
    ["@repo/gateway-service-udp"],
    ["@govuk-once/flex-gateway-client"],
  ])("refuses %s", (source) => {
    expect(restrictedImports(infraConstructs, source)).toEqual([RULE]);
  });
});

describe("sectionInfra", () => {
  const frontdoor = sectionInfra("frontdoor");

  it.each([
    ["@repo/infra-constructs"],
    ["@repo/utils/sorted-names"],
    ["@repo/platform-contract/headers"],
    ["@repo/key-tables/item"],
    ["@repo/frontdoor-shared"],
    ["@repo/frontdoor-origin-request"],
    ["aws-cdk-lib/aws-s3"],
  ])("allows %s", (source) => {
    expect(restrictedImports(frontdoor, source)).toEqual([]);
  });

  it.each([
    ["@repo/infra-app"],
    ["@repo/infra-constructs-extra"],
    ["@repo/domain-infra"],
    ["@repo/gateway-runtime"],
    ["@repo/gateway-service-udp"],
    ["@govuk-once/flex-gateway-client"],
  ])("refuses %s", (source) => {
    expect(restrictedImports(frontdoor, source)).toEqual([RULE]);
  });

  it("applies to tests and leaves config files alone", () => {
    expect(
      restrictedImports(frontdoor, "@repo/infra-app", "test/helpers.ts"),
    ).toEqual([RULE]);
    expect(
      restrictedImports(frontdoor, "@repo/eslint-config", "eslint.config.ts"),
    ).not.toContain(RULE);
  });

  // Each names a module without the static import above.
  it.each([
    'export { x } from "@repo/domain-infra";',
    'export * from "@repo/domain-infra";',
    'const x = import("@repo/domain-infra");',
    'type X = import("@repo/domain-infra").X;',
    'import x = require("@repo/domain-infra");',
    'const x = import("../../../domains/infra/src/index.ts");',
    "const x = import(name);",
  ])("refuses %s", (code) => {
    expect(refusals(frontdoor, code)).toEqual([RULE]);
  });

  it.each([
    "export const x = 1;",
    'export { x } from "@repo/frontdoor-shared";',
    'const x = import("./bucket.ts");',
  ])("allows %s", (code) => {
    expect(refusals(frontdoor, code)).toEqual([]);
  });
});

// The rule finds the package from the file, so here the package is this one.
describe("a relative import", () => {
  it.each([
    ["src/example.ts", "../test/helpers.ts"],
    ["src/a/b/example.ts", "../../../test/helpers.ts"],
    ["src/example.ts", "./..names.ts"],
  ])("may stay in the package: %s imports %s", (filename, source) => {
    expect(restrictedImports(infraConstructs, source, filename)).toEqual([]);
  });

  it.each([
    ["src/example.ts", "../../infra/src/index.ts"],
    ["src/a/b/example.ts", "../../../../infra/src/index.ts"],
    ["test/helpers.ts", "../../infra/src/index.ts"],
    ["bin/example.ts", "../.."],
    ["src/example.ts", "/infra/src/index.ts"],
  ])("may not leave it: %s imports %s", (filename, source) => {
    expect(restrictedImports(infraConstructs, source, filename)).toEqual([
      RULE,
    ]);
  });
});
