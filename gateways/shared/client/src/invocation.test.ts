import { assert, describe, expect, it } from "vitest";

import { withCallerContext } from "./context.ts";
import { gatewayCall, GatewayInvocationError } from "./invocation.ts";

describe("gatewayCall", () => {
  // A function error that comes back just as the caller gives up is still the function's error.
  it("reports the transport's own failure, even one that arrives as the caller's signal fires", async () => {
    const controller = new AbortController();
    const call = gatewayCall("fixture", (invocation) => () => {
      controller.abort();
      return Promise.reject(
        new GatewayInvocationError(
          "function_error",
          "The gateway's function failed: Unhandled",
          invocation,
        ),
      );
    });

    const error: unknown = await withCallerContext(
      { deadline: Date.now() + 60_000 },
      () => call("getUser", {}, { signal: controller.signal }),
    ).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );

    assert.instanceOf(error, GatewayInvocationError);
    expect(error.reason).toBe("function_error");
    expect(error.operation).toBe("getUser");
  });
});
