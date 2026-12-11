import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

interface Manifest {
  readonly dependencies: Readonly<Record<string, string>>;
}

const manifest = (url: URL): Manifest =>
  JSON.parse(readFileSync(url, "utf-8")) as Manifest;

const codegen = manifest(new URL("../package.json", import.meta.url));
const schema = manifest(new URL("../../schema/package.json", import.meta.url));

// `schemaAjv` builds the Ajv the validators are compiled with, from `@repo/gateway-schema`'s
// copy. Codegen writes them out with its own copy's standalone generator, and bundles its own
// copy's formats into them. One version of each, or a validator is compiled by one Ajv and written
// by another.
describe("codegen's Ajv", () => {
  it.each(["ajv", "ajv-formats"])(
    "is at the version of %s the schemas are read with",
    (name) => {
      expect(codegen.dependencies[name]).toBeDefined();
      expect(codegen.dependencies[name]).toBe(schema.dependencies[name]);
    },
  );
});
