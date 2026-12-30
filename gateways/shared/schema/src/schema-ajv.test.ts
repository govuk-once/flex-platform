import ajvModule from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import { describe, expect, it } from "vitest";

import { type SchemaAjv, schemaAjv } from "./schema-ajv.ts";
import { UNEVALUATED_KEYWORDS } from "./schema-keywords.ts";

const Ajv2020 = ajvModule.default;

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

  it.each(["unevaluatedItems", "unevaluatedProperties"])(
    "refuses %s, strict or not",
    (keyword) => {
      for (const strict of [true, false]) {
        const compile = () =>
          schemaAjv({ strict }).compile({ [keyword]: true });
        expect(compile).toThrow(`"${keyword}" is not supported`);
      }
    },
  );

  it("knows every other keyword and format Ajv's 2020 class does", () => {
    const theirs = new Ajv2020({ strict: true });
    addFormatsModule.default(theirs, { mode: "full" });
    const ours = schemaAjv({ strict: true });
    const groups = (ajv: SchemaAjv) =>
      ajv.RULES.rules.map(({ type, rules }) => ({
        type,
        keywords: rules
          .map(({ keyword }) => keyword)
          .filter((keyword) => !UNEVALUATED_KEYWORDS.has(keyword)),
      }));

    expect(Object.keys(ours.RULES.all).sort()).toEqual(
      Object.keys(theirs.RULES.all).sort(),
    );
    // In the order Ajv applies them, by the type of value they apply to.
    expect(groups(ours)).toEqual(groups(theirs));
    expect(Object.keys(ours.formats)).toEqual(Object.keys(theirs.formats));
  });

  it("still holds a schema to the 2020-12 metaschema", () => {
    expect(() => schemaAjv({}).compile({ minLength: "1" })).toThrow(
      "schema is invalid",
    );
  });

  it("answers for a pattern beside a condition whichever way the condition goes", () => {
    const validate = schemaAjv({ strict: true }).compile({
      type: "object",
      patternProperties: { "^x-": { type: "string" } },
      if: { properties: { kind: { const: "a" } } },
      then: { properties: { value: { type: "string", minLength: 1 } } },
    });

    expect(validate({ kind: "b", "x-t": "ok" })).toBe(true);
    expect(validate({ kind: "b", "x-t": 1 })).toBe(false);
    expect(validate({ kind: "a", "x-t": "ok", value: "" })).toBe(false);
    expect(validate({ kind: "a", "x-t": "ok", value: "v" })).toBe(true);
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
