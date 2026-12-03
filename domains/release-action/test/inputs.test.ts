import { describe, expect, it } from "vitest";

import { readInputs } from "../src/inputs.js";

// As the runner passes them, with `action.yml`'s defaults filled in.
const GIVEN = {
  INPUT_DOMAIN: "example",
  INPUT_API: "https://production.flex-shared.once.service.gov.uk/ci",
  INPUT_BUNDLE: "dist/bundle.zip",
  INPUT_VERSION: "",
  "INPUT_WAIT-MINUTES": "17",
};

describe("readInputs", () => {
  it("reads what the workflow gave", () => {
    expect(readInputs(GIVEN)).toEqual({
      domain: "example",
      api: "https://production.flex-shared.once.service.gov.uk/ci",
      bundle: "dist/bundle.zip",
      waitMs: 17 * 60_000,
    });
  });

  it("reads a version the workflow named, without the space around it", () => {
    expect(readInputs({ ...GIVEN, INPUT_VERSION: " 1.4.2\n" }).version).toBe(
      "1.4.2",
    );
  });

  it.each([
    ["INPUT_DOMAIN", "", "`domain` must be the domain's name"],
    ["INPUT_DOMAIN", "Example", "`domain` must be the domain's name"],
    ["INPUT_DOMAIN", "../example", "`domain` must be the domain's name"],
    ["INPUT_API", "", "`api` must be the pipeline API's address"],
    ["INPUT_API", "http://shared.example/ci", "`api` must be"],
    ["INPUT_API", "https://shared.example/ci/", "`api` must be"],
    ["INPUT_API", "https://shared.example/ci?a=b", "`api` must be"],
    ["INPUT_API", "https://shared.example", "`api` must be"],
    ["INPUT_API", "https://user@shared.example/ci", "`api` must be"],
    ["INPUT_API", "https://Shared.example/ci", "`api` must be"],
    ["INPUT_BUNDLE", "", "`bundle` must be the bundle's path"],
    ["INPUT_VERSION", "v1.4.2", "`version` must be MAJOR.MINOR.PATCH"],
    ["INPUT_VERSION", "1.4.2-rc.1", "`version` must be MAJOR.MINOR.PATCH"],
    ["INPUT_WAIT-MINUTES", "", "`wait-minutes` must be a whole number"],
    ["INPUT_WAIT-MINUTES", "0", "`wait-minutes` must be a whole number"],
    ["INPUT_WAIT-MINUTES", "1.5", "`wait-minutes` must be a whole number"],
    ["INPUT_WAIT-MINUTES", "100", "`wait-minutes` must be a whole number"],
  ])("refuses %s as %j", (name, value, message) => {
    expect(() => readInputs({ ...GIVEN, [name]: value })).toThrow(message);
  });
});
