import { describe, expect, it } from "vitest";

import { ProblemsError } from "./problems-error.ts";

describe("ProblemsError", () => {
  it("says every problem on a line of its own, under the header", () => {
    const error = new ProblemsError("The config is not valid:", ["a", "b"]);

    expect(error.message).toBe("The config is not valid:\n  - a\n  - b");
    expect(error.problems).toEqual(["a", "b"]);
  });

  it("follows the problems with what comes after them", () => {
    const error = new ProblemsError("Refused:", ["a"], ["Run it again."]);

    expect(error.message).toBe("Refused:\n  - a\nRun it again.");
  });

  it("is named for the class that was thrown, and keeps its cause", () => {
    class ConfigError extends ProblemsError {}
    const cause = new Error("underneath");
    const error = new ConfigError("Refused:", ["a"], [], { cause });

    expect(error.name).toBe("ConfigError");
    expect(error.cause).toBe(cause);
    expect(new ProblemsError("Refused:", []).name).toBe("ProblemsError");
  });
});
