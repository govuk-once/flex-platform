import { fileURLToPath } from "node:url";

import type { TestUserConfig } from "vitest/config";
import { defineConfig } from "vitest/config";

export function createVitestConfig(overrides: TestUserConfig = {}) {
  return defineConfig({
    test: {
      globals: false,
      environment: "node",
      // Scaffolded packages may not have tests yet; don't fail their `test` task over it.
      passWithNoTests: true,
      // Each package's own module cache, under its root. By default every package shares one at
      // the workspace root, and each run clears it when the lockfile changes, so packages tested
      // in parallel delete it under each other and fail with ENOTEMPTY.
      fsModuleCachePath: "node_modules/.vitest-cache",
      globalSetup: fileURLToPath(
        new URL("temporary-directory.ts", import.meta.url),
      ),
      // Two workers per package, with the root `test` script running a package for every two
      // cores, so the run uses each core once. Turborepo's 10 packages with a worker per core each
      // slowed single tests past their timeouts, and took longer.
      maxWorkers: 2,
      coverage: {
        provider: "v8",
        reporter: ["text", "lcov"],
      },
      ...overrides,
    },
  });
}
