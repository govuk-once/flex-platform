import type { Linter } from "eslint";
import { defineConfig } from "eslint/config";

import { base } from "./base.ts";
import { NO_INLINE_CONFIG } from "./no-inline-config.ts";
import { oneWayImports } from "./one-way-imports.ts";

// The infrastructure is layered, and imports run one way, so there are no cycles:
//
//   infra/constructs  ->  a section's infra/  ->  infra/app
//
// infra/constructs is what every section shares. A section's infra/ (frontdoor/infra,
// domains/infra, gateways/infra, shared/infra) builds on it and on its own section's code, never
// another section's.
// infra/app joins the sections, and nothing imports it. Packages outside the workspace are free.
// No relative path leaves a package, which would reach another section without naming it.

const FILES = ["src/**/*.ts", "test/**/*.ts", "bin/**/*.ts"];

function restrictWorkspaceImports(
  allowed: readonly string[],
  message: string,
): Linter.Config {
  return {
    files: FILES,
    linterOptions: NO_INLINE_CONFIG,
    plugins: { infra: { rules: { "one-way-imports": oneWayImports } } },
    rules: {
      "infra/one-way-imports": ["error", { allowed: [...allowed], message }],
    },
  };
}

/** For `infra/constructs`, the base layer: it imports no section and not the app. */
export const infraConstructs = defineConfig(
  ...base,
  restrictWorkspaceImports(
    ["utils/"],
    "infra/constructs is shared by every section, so it may import @repo/utils and nothing else from the workspace.",
  ),
);

/**
 * For a section's `infra/` package, such as `frontdoor/infra` with section `frontdoor`: it may
 * import `@repo/infra-constructs`, the libraries in `packages/lib` that belong to no section
 * (`@repo/utils`, `@repo/platform-contract` and `@repo/key-tables`) and its own section's
 * `@repo/<section>-` packages, and no other section's, nor the app.
 */
export function sectionInfra(section: string) {
  return defineConfig(
    ...base,
    restrictWorkspaceImports(
      [
        "infra-constructs$",
        "utils/",
        "platform-contract/",
        "key-tables/",
        `${section}-`,
      ],
      `A section's infrastructure may import @repo/infra-constructs, @repo/utils, @repo/platform-contract, @repo/key-tables and its own section's packages (@repo/${section}-*). Another section's names reach it as props, from infra/app.`,
    ),
  );
}
