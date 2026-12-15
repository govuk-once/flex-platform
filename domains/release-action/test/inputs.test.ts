import { describe, expect, it } from "vitest";

import { readInputs, readPlanInputs } from "../src/inputs.js";

// As the runner passes them, with `action.yml`'s defaults filled in.
const GIVEN = {
  INPUT_DOMAIN: "example",
  INPUT_API: "https://production.flex-shared.once.service.gov.uk/ci",
  INPUT_BUNDLE: "dist/bundle.zip",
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
    ["INPUT_WAIT-MINUTES", "", "`wait-minutes` must be a whole number"],
    ["INPUT_WAIT-MINUTES", "0", "`wait-minutes` must be a whole number"],
    ["INPUT_WAIT-MINUTES", "1.5", "`wait-minutes` must be a whole number"],
    ["INPUT_WAIT-MINUTES", "100", "`wait-minutes` must be a whole number"],
  ])("refuses %s as %j", (name, value, message) => {
    expect(() => readInputs({ ...GIVEN, [name]: value })).toThrow(message);
  });
});

describe("readPlanInputs", () => {
  const PLAN = {
    INPUT_DOMAIN: "example",
    INPUT_ENVIRONMENT: "development",
    INPUT_API: "https://production.flex-shared.once.service.gov.uk/ci",
    INPUT_BUNDLE: "dist/bundle.zip",
  };

  it("reads what the workflow gave, and takes no wait", () => {
    expect(readPlanInputs(PLAN)).toEqual({
      domain: "example",
      environment: "development",
      api: "https://production.flex-shared.once.service.gov.uk/ci",
      bundle: "dist/bundle.zip",
    });
  });

  // The environment goes into the address asked, as the domain does.
  it.each([
    ["INPUT_ENVIRONMENT", "", "`environment` must be the platform's"],
    ["INPUT_ENVIRONMENT", "Development", "`environment` must be"],
    ["INPUT_ENVIRONMENT", "development/../staging", "`environment` must be"],
    ["INPUT_ENVIRONMENT", "development?x", "`environment` must be"],
    ["INPUT_DOMAIN", "../example", "`domain` must be the domain's name"],
    ["INPUT_API", "http://shared.example/ci", "`api` must be"],
    ["INPUT_BUNDLE", "", "`bundle` must be the bundle's path"],
  ])("refuses %s as %j", (name, value, message) => {
    expect(() => readPlanInputs({ ...PLAN, [name]: value })).toThrow(message);
  });
});
