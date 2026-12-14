import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { sourceManifest } from "./source-manifest.ts";

describe("sourceManifest", () => {
  let directory = "";
  const write = (manifest: unknown) => {
    writeFileSync(
      path.join(directory, "package.json"),
      JSON.stringify(manifest),
    );
  };

  beforeEach(() => {
    directory = mkdtempSync(path.join(tmpdir(), "source-manifest-"));
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it("reads both dependency fields", () => {
    write({
      name: "@scope/a",
      version: "1.2.3",
      description: "A package.",
      type: "module",
      dependencies: { pino: "10.4.0" },
      peerDependencies: { zod: "^4.1.0" },
      devDependencies: { vitest: "5.1.2" },
    });
    expect(sourceManifest(directory)).toEqual({
      name: "@scope/a",
      version: "1.2.3",
      description: "A package.",
      dependencies: { pino: "10.4.0" },
      peerDependencies: { zod: "^4.1.0" },
    });
  });

  it("gives an absent dependency field as an empty one", () => {
    write({ name: "@scope/b", version: "0.1.0", description: "B." });
    expect(sourceManifest(directory)).toEqual({
      name: "@scope/b",
      version: "0.1.0",
      description: "B.",
      dependencies: {},
      peerDependencies: {},
    });
  });

  it("refuses a manifest missing a field it gives", () => {
    write({ name: "@scope/c", version: "0.1.0" });
    expect(() => sourceManifest(directory)).toThrow(/description/);
  });

  it("refuses a dependency without a range", () => {
    write({
      name: "@scope/d",
      version: "0.1.0",
      description: "D.",
      peerDependencies: { zod: 4 },
    });
    expect(() => sourceManifest(directory)).toThrow(/peerDependencies/);
  });
});
