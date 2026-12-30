import { describe, expect, it } from "vitest";

import { holdsKey } from "./holds-key.ts";

describe("holdsKey", () => {
  it.each([
    '{ "__proto__": 1 }',
    '{ "a": { "b": [1, null, { "__proto__": {} }] } }',
    '[[{ "a": 1 }, { "__proto__": null }]]',
  ])("finds the key in %s", (json) => {
    expect(holdsKey(JSON.parse(json), "__proto__")).toBe(true);
  });

  it.each([
    '{ "a": "__proto__", "b": ["__proto__"], "c": { "proto": {} } }',
    '"__proto__"',
    "null",
    "1",
  ])("finds none in %s, which holds the name only as a value", (json) => {
    expect(holdsKey(JSON.parse(json), "__proto__")).toBe(false);
  });

  it("reads a value nested deeper than a call stack", () => {
    const depth = 200_000;
    const nested = (inner: string) =>
      JSON.parse(`${"[".repeat(depth)}${inner}${"]".repeat(depth)}`) as unknown;

    expect(holdsKey(nested('{ "key": 1 }'), "key")).toBe(true);
    expect(holdsKey(nested("{}"), "key")).toBe(false);
  });

  it("ends on a value that refers to itself", () => {
    const value: Record<string, unknown> = {};
    value.self = [value];

    expect(holdsKey(value, "key")).toBe(false);
  });
});
