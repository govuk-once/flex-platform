import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import setup from "./temporary-directory.ts";

describe("a run's temporary directory", () => {
  it("is the one its tests use", () => {
    expect(path.basename(tmpdir())).toMatch(/^flex-test-/);
  });

  it("is deleted with everything in it when the run ends", () => {
    const before = tmpdir();
    const teardown = setup();
    const left = mkdtempSync(path.join(tmpdir(), "cdk.out"));

    expect(path.dirname(path.dirname(left))).toBe(before);
    teardown();

    expect(existsSync(path.dirname(left))).toBe(false);
    expect(tmpdir()).toBe(before);
  });
});
