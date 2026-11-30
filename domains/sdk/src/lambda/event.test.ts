import { describe, expect, it } from "vitest";

import type { ProxyEvent } from "./event.ts";
import { appRequestFrom, proxyResultFrom } from "./event.ts";

function requestWith(fields: Partial<ProxyEvent>) {
  return appRequestFrom({
    httpMethod: "GET",
    path: "/v1/todos",
    multiValueHeaders: null,
    multiValueQueryStringParameters: null,
    body: null,
    isBase64Encoded: false,
    ...fields,
  });
}

describe("appRequestFrom", () => {
  it("reads an event with nothing but a method and a path", () => {
    expect(appRequestFrom({ httpMethod: "GET", path: "/v1/todos" })).toEqual({
      method: "GET",
      path: "/v1/todos",
      query: new Map(),
      headers: new Map(),
      body: "",
    });
  });

  it.each(["/v1/todos/..", "/v1//todos", "/v1/a?b#c", "/v1/a%41", "/v1/a\\b"])(
    "hands on the path %j as it arrived",
    (path) => {
      expect(requestWith({ path }).path).toBe(path);
    },
  );

  it("keeps every value of a query parameter, as it is", () => {
    const { query } = requestWith({
      multiValueQueryStringParameters: {
        tag: ["a", "b"],
        text: ["a+b %41&c=d"],
        empty: [""],
        none: [],
      },
    });

    expect(query).toEqual(
      new Map<string, string | string[]>([
        ["tag", ["a", "b"]],
        ["text", "a+b %41&c=d"],
        ["empty", ""],
      ]),
    );
  });

  it("reads a header whatever the case of its name, without the space around it", () => {
    const { headers } = requestWith({
      multiValueHeaders: { "Content-Type": [" application/json\t"] },
    });

    expect(headers).toEqual(new Map([["content-type", "application/json"]]));
  });

  it.each([
    [{ "x-flex-secure": ["a", "b"] }],
    [{ "x-flex-secure": ["a"], "X-Flex-Secure": ["b"] }],
  ])("keeps every value of a repeated header: %j", (multiValueHeaders) => {
    expect(requestWith({ multiValueHeaders }).headers).toEqual(
      new Map([["x-flex-secure", "a, b"]]),
    );
  });

  it.each([
    ["text", '{"title":"caf\u00e9"}'],
    ["text with a byte order mark", '\ufeff{"title":"caf\u00e9"}'],
  ])("reads a body of %s, sent as it is or as base64", (_, body) => {
    const read = { body: '{"title":"caf\u00e9"}' };

    expect(requestWith({ body })).toMatchObject(read);
    expect(
      requestWith({
        body: Buffer.from(body).toString("base64"),
        isBase64Encoded: true,
      }),
    ).toMatchObject(read);
  });
});

describe("proxyResultFrom", () => {
  it("answers with the status, the headers and the body as text", async () => {
    const response = new Response('{"id":"1"}', {
      status: 201,
      headers: { "content-type": "application/json", "x-correlation-id": "1" },
    });

    expect(await proxyResultFrom(response)).toEqual({
      statusCode: 201,
      headers: { "content-type": "application/json", "x-correlation-id": "1" },
      body: '{"id":"1"}',
      isBase64Encoded: false,
    });
  });
});
