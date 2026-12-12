import { assert, describe, expect, it } from "vitest";

import { ownFields } from "./own-fields.ts";

const ALLOWED = new Set(["name", "version"]);

describe("ownFields", () => {
  it("gives the fields a plain object holds", () => {
    const fields = ownFields({ name: "example", version: 2 }, ALLOWED);

    assert(fields !== undefined);
    expect([...fields]).toEqual([
      ["name", "example"],
      ["version", 2],
    ]);
  });

  it("takes an object that leaves an allowed field out", () => {
    expect(ownFields({}, ALLOWED)?.size).toBe(0);
    expect(ownFields({ name: null }, ALLOWED)?.get("name")).toBeNull();
  });

  it("refuses an object that names any other field", () => {
    expect(ownFields({ name: "example", extra: 1 }, ALLOWED)).toBeUndefined();
  });

  it.each([null, undefined, "text", 1, true, [], [{ name: "example" }]])(
    "refuses %j, which is no plain object",
    (value) => {
      expect(ownFields(value, ALLOWED)).toBeUndefined();
    },
  );

  it("holds nothing the object only inherits", () => {
    const fields = ownFields(JSON.parse("{}"), new Set(["constructor"]));

    assert(fields !== undefined);
    expect(fields.has("constructor")).toBe(false);
    expect(fields.get("toString")).toBeUndefined();
  });

  it("refuses `__proto__` as a field, as any other it was not told of", () => {
    expect(
      ownFields(JSON.parse('{"__proto__": {"name": "example"}}'), ALLOWED),
    ).toBeUndefined();
  });
});
