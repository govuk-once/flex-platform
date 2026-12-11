import { describe, expect, it } from "vitest";

import { invocationFields } from "./invocation.ts";

describe("invocationFields", () => {
  it("names Lambda's ID for the invocation and the version run", () => {
    expect(
      invocationFields({
        awsRequestId: "request-1",
        functionVersion: "$LATEST",
      }),
    ).toEqual({
      lambdaRequestId: "request-1",
      functionVersion: "$LATEST",
    });
  });
});
