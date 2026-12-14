import { describe, expect, it } from "vitest";

import { createTestClient } from "../../test/fixtures/test-client.ts";
import { type Fetch, verbs } from "./send.ts";

// Every request `verbs` builds, with its body read.
function captured() {
  const sent: { method: string; contentType: string | null; body: string }[] =
    [];
  const fetch: Fetch = async (request) => {
    sent.push({
      method: request.method,
      contentType: request.headers.get("content-type"),
      body: await request.text(),
    });
    return new Response(null, { status: 204 });
  };
  return { sent, client: verbs(fetch) };
}

describe("verbs", () => {
  it("says a POST, PUT or PATCH is JSON when it sends no body, as the Frontdoor requires", async () => {
    const { sent, client } = captured();

    await client.post("/v1/a");
    await client.put("/v1/a");
    await client.patch("/v1/a");

    expect(sent).toEqual(
      ["POST", "PUT", "PATCH"].map((method) => ({
        method,
        contentType: "application/json",
        body: "",
      })),
    );
  });

  it("sends a body it is given as JSON", async () => {
    const { sent, client } = captured();

    await client.post("/v1/a", { a: 1 });

    expect(sent).toEqual([
      { method: "POST", contentType: "application/json", body: '{"a":1}' },
    ]);
  });

  it("sends a GET or DELETE with no content type and no body", async () => {
    const { sent, client } = captured();

    await client.get("/v1/a");
    await client.delete("/v1/a");

    expect(sent).toEqual(
      ["GET", "DELETE"].map((method) => ({
        method,
        contentType: null,
        body: "",
      })),
    );
  });

  it("reaches a route that declares no body with a body-less POST", async () => {
    const client = createTestClient({
      name: "domain-a",
      routes: {
        "POST /v1/ping": {
          handler: () => ({ status: 204 }),
          responses: { 204: null },
        },
      },
    });

    expect((await client.post("/v1/ping")).status).toBe(204);
  });
});
