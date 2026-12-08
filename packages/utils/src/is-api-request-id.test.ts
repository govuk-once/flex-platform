import { describe, expect, it } from "vitest";

import { isApiRequestId } from "./is-api-request-id.ts";

const REQUEST_ID = "0f3a7c52-1d4e-4b8a-9c6f-2e5d8a1b7c43";

describe("isApiRequestId", () => {
  it.each([REQUEST_ID, REQUEST_ID.toUpperCase()])("takes %s", (value) => {
    expect(isApiRequestId(value)).toBe(true);
  });

  it.each<[string, unknown]>([
    ["an empty value", ""],
    ["a value that is not a UUID", "not-a-request-id"],
    ["a UUID followed by a line break", `${REQUEST_ID}\n`],
    // A pattern's test turns its argument into text, and an array's text is its item's.
    ["an array holding one", [REQUEST_ID]],
    ["a value that is not text", 7],
  ])("refuses %s", (_, value) => {
    expect(isApiRequestId(value)).toBe(false);
  });
});
