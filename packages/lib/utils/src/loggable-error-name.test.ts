import { describe, expect, it } from "vitest";

import { loggableErrorName } from "./loggable-error-name.ts";

function named(name: string): Error {
  return Object.assign(new Error("SYNTHETIC message"), { name });
}

describe("loggableErrorName", () => {
  it.each(["AccessDeniedException", "ResourceNotFoundException", "Error"])(
    "gives the name %s",
    (name) => {
      expect(loggableErrorName(named(name))).toBe(name);
    },
  );

  it.each([
    ["a name that isn't one", named("SYNTHETIC text\nfrom the service")],
    ["a name longer than one", named("A".repeat(65))],
    ["no name", named("")],
    ["something that isn't an error", "SYNTHETIC text"],
  ])("says only that the error has no name for %s", (_, error) => {
    expect(loggableErrorName(error)).toBe("unnamed_error");
  });
});
