import { describe, expect, it } from "vitest";

import { isFrontdoorRequestId } from "./is-frontdoor-request-id.ts";

describe("isFrontdoorRequestId", () => {
  it("takes a CloudFront request ID", () => {
    expect(
      isFrontdoorRequestId(
        "Gx3kq8VbN2mZpQ7rT1sYwA9cE4fH6jL0uI5oD8nB2vK3xR7yS1tW4g==",
      ),
    ).toBe(true);
  });

  it.each<[string, unknown]>([
    ["an empty value", ""],
    ["a value too long", "a".repeat(129)],
    ["a space", "a b"],
    ["a dot", "a.b"],
    ["a quote", 'a"b'],
    ["a value that is not text", 7],
  ])("refuses %s", (_, value) => {
    expect(isFrontdoorRequestId(value)).toBe(false);
  });
});
