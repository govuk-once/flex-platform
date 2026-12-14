import { describe, expect, it } from "vitest";

import { schemaAjv } from "./schema-ajv.ts";

// What every reader of a schema shares, whatever options it adds of its own.
describe("schemaAjv", () => {
  it("reads a field as one the object has, not one it inherits", () => {
    const validate = schemaAjv({}).compile({
      type: "object",
      required: ["constructor"],
    });

    expect(validate({})).toBe(false);
    expect(validate(JSON.parse('{"constructor":1}'))).toBe(true);
  });

  it("does not hold an object to a prototype member it does not have", () => {
    const validate = schemaAjv({}).compile({
      type: "object",
      properties: { toString: { type: "string" } },
    });

    expect(validate({})).toBe(true);
  });

  it("checks a format in full", () => {
    const validate = schemaAjv({}).compile({ type: "string", format: "date" });

    expect(validate("2026-02-28")).toBe(true);
    // Shaped like a date, which is all the fast formats check.
    expect(validate("2026-02-30")).toBe(false);
  });

  it("reads the 2020-12 dialect", () => {
    const validate = schemaAjv({}).compile({
      type: "array",
      prefixItems: [{ type: "string" }],
      items: false,
    });

    expect(validate(["a"])).toBe(true);
    expect(validate(["a", "b"])).toBe(false);
  });

  it("adds a reader's own options to those", () => {
    const strict = () => schemaAjv({ strict: true }).compile({ unknown: 1 });
    const lenient = schemaAjv({ strict: false, logger: false }).compile({
      unknown: 1,
    });

    expect(strict).toThrow("unknown keyword");
    expect(lenient("anything")).toBe(true);
  });
});
