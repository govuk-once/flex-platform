import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { buildVersion } from "./version.ts";

// What a version may be is `isBundleVersion`'s to say, and tested there.
const NOT_VERSIONS = [
  "v1.4.2",
  "1.4",
  "1.4.2-rc.1",
  "1.4.2+abc",
  "01.4.2",
  "1.4.2 ",
  "1.4.2\n",
  "1234567890.0.0",
  "",
];

let repo: string;

beforeEach(async () => {
  repo = await mkdtemp(path.join(tmpdir(), "flex-version-"));
});

afterEach(async () => {
  await rm(repo, { recursive: true, force: true });
});

const manifest = (text: string) =>
  writeFile(path.join(repo, "package.json"), text);

describe("buildVersion", () => {
  it("answers the version package.json holds", async () => {
    await manifest('{ "name": "domain-a", "version": "1.10.0" }');

    expect(await buildVersion(undefined, repo)).toBe("1.10.0");
  });

  it("answers the version the command names, and reads no package.json", async () => {
    expect(await buildVersion("2.0.0", repo)).toBe("2.0.0");

    await manifest('{ "version": "1.10.0" }');

    expect(await buildVersion("2.0.0", repo)).toBe("2.0.0");
  });

  it.each(NOT_VERSIONS)("refuses %j as the version named", async (version) => {
    await manifest('{ "version": "1.10.0" }');

    await expect(buildVersion(version, repo)).rejects.toThrow(
      /^--version must be MAJOR\.MINOR\.PATCH, such as 1\.4\.2, and nothing more$/,
    );
  });

  it.each([...NOT_VERSIONS, 142, null])(
    "refuses %j as package.json's version",
    async (version) => {
      await manifest(JSON.stringify({ version }));

      await expect(buildVersion(undefined, repo)).rejects.toThrow(
        "package.json's version must be MAJOR.MINOR.PATCH, such as 1.4.2, and nothing more. Set it there, or name the version with --version",
      );
    },
  );

  it.each(["{}", "[]", '"1.4.2"', "SYNTHETIC"])(
    "refuses a package.json of %s, and repeats nothing of it",
    async (text) => {
      await manifest(text);

      await expect(buildVersion(undefined, repo)).rejects.toThrow(
        /^package\.json's version must be MAJOR\.MINOR\.PATCH, such as 1\.4\.2, and nothing more\. Set it there, or name the version with --version$/,
      );
    },
  );

  it("says how to name a version where there is no package.json", async () => {
    await expect(buildVersion(undefined, repo)).rejects.toThrow(
      "There is no package.json here to read the version from. Run the command in the domain's repository, or name the version with --version",
    );
  });
});
