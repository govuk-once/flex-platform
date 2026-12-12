import { describe, expect, it } from "vitest";

import { PACKAGE_OUTPUT } from "./package-output.ts";

describe("PACKAGE_OUTPUT", () => {
  it("names each file without a hash", () => {
    expect(PACKAGE_OUTPUT.entryFileNames).not.toContain("[hash]");
    expect(PACKAGE_OUTPUT.chunkFileNames).not.toContain("[hash]");
    expect(PACKAGE_OUTPUT).toEqual({
      format: "esm",
      entryFileNames: "[name].js",
      chunkFileNames: "[name].js",
    });
  });
});
