import { describe, expect, it } from "vitest";

import { bundleVersion } from "../src/version.js";

describe("bundleVersion", () => {
  it("answers the version the file holds, as `flex build` writes it", () => {
    expect(bundleVersion("1.10.0\n")).toBe("1.10.0");
    expect(bundleVersion("0.0.0")).toBe("0.0.0");
    expect(bundleVersion(" 1.4.2\r\n")).toBe("1.4.2");
  });

  it("refuses anything the platform wouldn't take as a version, and repeats nothing of it", () => {
    for (const text of [
      "v1.4.2",
      "1.4",
      "1.4.2-rc.1",
      "1.4.2+abc",
      "01.4.2",
      "1.4.2\n1.4.3\n",
      "1234567890.0.0",
      '{ "version": "1.4.2" }',
      "SYNTHETIC",
      "",
    ]) {
      expect(() => bundleVersion(text)).toThrow(
        /^The version beside the bundle must be MAJOR\.MINOR\.PATCH, such as 1\.4\.2, and nothing more\. `flex build` writes it$/,
      );
    }
  });
});
