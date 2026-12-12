import { describe, expect, it } from "vitest";

import { callerTokenAudience } from "./caller-token.ts";

describe("callerTokenAudience", () => {
  it("names the environment's gateways", () => {
    expect(callerTokenAudience("production")).toBe("flex:production:gateways");
  });
});
