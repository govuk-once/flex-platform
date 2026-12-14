import { describe, expect, it } from "vitest";

import { declaredTypes } from "./declared-types.ts";

describe("declaredTypes", () => {
  it("gives undefined for a schema that names no type, nullable or not", () => {
    expect(declaredTypes({})).toBeUndefined();
    expect(declaredTypes({ nullable: true })).toBeUndefined();
  });

  it("reads one type written as a string", () => {
    expect(declaredTypes({ type: "string" })).toEqual(["string"]);
  });

  it("reads several types in the order written", () => {
    expect(declaredTypes({ type: ["number", "string"] })).toEqual([
      "number",
      "string",
    ]);
  });

  it("adds null for nullable: true", () => {
    expect(declaredTypes({ type: "string", nullable: true })).toEqual([
      "string",
      "null",
    ]);
  });

  it("adds nothing for nullable: true beside a list that already holds null", () => {
    expect(declaredTypes({ type: ["null", "string"], nullable: true })).toEqual(
      ["null", "string"],
    );
  });

  it("adds nothing for nullable: false", () => {
    expect(declaredTypes({ type: "string", nullable: false })).toEqual([
      "string",
    ]);
  });
});
