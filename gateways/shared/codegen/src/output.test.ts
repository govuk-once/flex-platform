import { assert, describe, expect, it } from "vitest";

import { assertIdentifier, formatSource } from "./output.ts";

describe("assertIdentifier", () => {
  it.each(["a", "$a_1", "constructor"])("accepts %s", (name) => {
    expect(() => {
      assertIdentifier(name, "Outcome");
    }).not.toThrow();
  });

  it("refuses what isn't an identifier, and the one that names a prototype", () => {
    expect(() => {
      assertIdentifier("a-b", "Outcome");
    }).toThrow('Outcome "a-b" is not a valid JavaScript identifier');
    expect(() => {
      assertIdentifier("__proto__", "Outcome");
    }).toThrow('Outcome cannot be named "__proto__".');
  });
});

describe("formatSource", () => {
  it("refuses output it cannot parse, keeping the formatter's reason as the cause", async () => {
    const refusal = await formatSource("export const = ;", "babel").catch(
      (caught: unknown) => caught,
    );

    assert.instanceOf(refusal, Error);
    expect(refusal.message).toBe("Generated output is not parseable");
    expect(refusal.cause).toBeInstanceOf(Error);
  });
});
