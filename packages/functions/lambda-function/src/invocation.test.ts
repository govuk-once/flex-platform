import { traceIdFor } from "@repo/cloudfront-js-utils/trace-id-for";
import { describe, expect, it } from "vitest";

import { invocationFields, invocationTraceId } from "./invocation.ts";

describe("invocationTraceId", () => {
  const context = { awsRequestId: "request-1", functionVersion: "$LATEST" };

  it("makes a trace ID from Lambda's ID for the invocation and when it started", () => {
    expect(invocationTraceId(context, 1_796_558_400_000)).toBe(
      traceIdFor("request-1", 1_796_558_400),
    );
  });

  it("makes a different one for another invocation", () => {
    expect(invocationTraceId(context, 0)).not.toBe(
      invocationTraceId({ ...context, awsRequestId: "request-2" }, 0),
    );
  });
});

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
