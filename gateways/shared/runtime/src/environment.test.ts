import { describe, expect, it } from "vitest";

import { readEnvironment } from "./environment.ts";

const LAMBDA_ENV = {
  FLEX_ENVIRONMENT: "development",
  AWS_LAMBDA_FUNCTION_VERSION: "7",
};

describe("readEnvironment", () => {
  it("returns the environment the deployment names and the function's version", () => {
    expect(readEnvironment(LAMBDA_ENV)).toEqual({
      environment: "development",
      functionVersion: "7",
    });
  });

  it.each([
    ["unset", undefined],
    ["blank", "  "],
  ])("refuses to start with FLEX_ENVIRONMENT %s", (_, value) => {
    expect(() =>
      readEnvironment({ ...LAMBDA_ENV, FLEX_ENVIRONMENT: value }),
    ).toThrow("Environment variable FLEX_ENVIRONMENT must be set");
  });

  it("refuses to start without AWS_LAMBDA_FUNCTION_VERSION", () => {
    expect(() =>
      readEnvironment({
        ...LAMBDA_ENV,
        AWS_LAMBDA_FUNCTION_VERSION: undefined,
      }),
    ).toThrow("Environment variable AWS_LAMBDA_FUNCTION_VERSION must be set");
  });
});
