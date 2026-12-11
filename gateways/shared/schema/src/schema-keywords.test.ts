import { describe, expect, it } from "vitest";

import { subschemasIn } from "./schema-keywords.ts";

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
