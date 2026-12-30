import { describe, expect, it } from "vitest";

import { parseResponse } from "./response.ts";

const answered = (data: string) =>
  new TextEncoder().encode(`{ "ok": true, "outcome": "ok", "data": ${data} }`);

describe("parseResponse", () => {
  it("gives the data as it was sent", () => {
    expect(parseResponse(answered('{ "id": ["__proto__"] }'))).toEqual({
      ok: true,
      outcome: "ok",
      data: { id: ["__proto__"] },
    });
  });

  it.each([
    '{ "__proto__": { "isAdmin": true } }',
    String.raw`{ "items": [{ "\u005f_proto__": {} }] }`,
  ])("refuses data that holds a field named __proto__: %s", (data) => {
    expect(parseResponse(answered(data))).toBeUndefined();
  });
});
