import { describe, expect, it } from "vitest";

import { isServedMethod, SERVED_METHODS } from "./served-methods.ts";

describe("isServedMethod", () => {
  it.each(SERVED_METHODS)("takes %s", (method) => {
    expect(isServedMethod(method)).toBe(true);
  });

  it.each(["HEAD", "OPTIONS", "TRACE", "CONNECT", "get", "", "toString"])(
    "refuses %j",
    (method) => {
      expect(isServedMethod(method)).toBe(false);
    },
  );
});
