import { describe, expect, it } from "vitest";

import { GatewayError, isDeclaredError } from "./errors.ts";

describe("GatewayError", () => {
  it("carries code and message", () => {
    const err = new GatewayError("INVALID_INPUT", "bad input");
    expect(err.code).toBe("INVALID_INPUT");
    expect(err.message).toBe("bad input");
    expect(err.name).toBe("GatewayError");
  });

  it("is an Error", () => {
    const err = new GatewayError("INTERNAL", "boom");
    expect(err).toBeInstanceOf(Error);
  });
});

describe("isDeclaredError", () => {
  it("takes a GatewayError with one of the gateway's codes", () => {
    expect(isDeclaredError(new GatewayError("NOT_FOUND", "gone"))).toBe(true);
  });

  it.each([
    ["any other error", new Error("boom")],
    [
      "a GatewayError whose code is not one",
      new GatewayError("toString" as never, "boom"),
    ],
    ["something that isn't an error", { code: "NOT_FOUND" }],
  ])("refuses %s", (_, err) => {
    expect(isDeclaredError(err)).toBe(false);
  });
});
