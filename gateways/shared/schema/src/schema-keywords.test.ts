import { describe, expect, it } from "vitest";

import { schemaAjv } from "./schema-ajv.ts";
import {
  SUBSCHEMA_LISTS,
  SUBSCHEMA_MAPS,
  SUBSCHEMAS,
  subschemasIn,
  UNREAD_KEYWORDS,
} from "./schema-keywords.ts";

describe("subschemasIn", () => {
  it("gives the schemas a keyword holds, however it holds them", () => {
    const a = { type: "string" };
    const b = { type: "number" };

    expect(subschemasIn("properties", { a, b })).toEqual([a, b]);
    expect(subschemasIn("allOf", [a, b])).toEqual([a, b]);
    expect(subschemasIn("prefixItems", [a])).toEqual([a]);
    expect(subschemasIn("items", a)).toEqual([a]);
    expect(subschemasIn("additionalProperties", false)).toEqual([false]);
  });

  it("gives none for a keyword that holds values", () => {
    const written = { $ref: "Name" };

    expect(subschemasIn("const", written)).toEqual([]);
    expect(subschemasIn("enum", [written])).toEqual([]);
    expect(subschemasIn("default", written)).toEqual([]);
    expect(subschemasIn("examples", [written])).toEqual([]);
  });

  it("gives none where a keyword does not hold what its kind holds", () => {
    expect(subschemasIn("properties", [{ type: "string" }])).toEqual([]);
    expect(subschemasIn("allOf", { type: "string" })).toEqual([]);
  });
});

// What Ajv accepts and no walk reads. None holds a schema that is applied to a value: Ajv never
// applies `contentSchema`, and one in `definitions` is reached only by a pointer, which codegen
// refuses.
const HOLDS_NO_APPLIED_SCHEMA = [
  "$async $comment $dynamicAnchor $dynamicRef $id $recursiveAnchor $recursiveRef $ref $schema",
  "$vocabulary const contentEncoding contentMediaType contentSchema default definitions",
  "dependentRequired deprecated description enum examples exclusiveMaximum exclusiveMinimum",
  "format id maxContains maxItems maxLength maxProperties maximum minContains minItems minLength",
  "minProperties minimum multipleOf nullable pattern readOnly required title type uniqueItems",
  "writeOnly",
].flatMap((line) => line.split(" "));

describe("the keywords Ajv accepts", () => {
  it("are each walked, refused, or known to hold no schema that applies", () => {
    // An Ajv that takes another keyword fails here, so someone decides which it is.
    const placed = new Set([
      ...SUBSCHEMA_MAPS,
      ...SUBSCHEMA_LISTS,
      ...SUBSCHEMAS,
      ...UNREAD_KEYWORDS,
      ...HOLDS_NO_APPLIED_SCHEMA,
    ]);
    const accepted = Object.keys(schemaAjv({ strict: true }).RULES.keywords);

    expect(accepted).toContain("properties");
    expect(accepted.filter((keyword) => !placed.has(keyword))).toEqual([]);
  });
});
