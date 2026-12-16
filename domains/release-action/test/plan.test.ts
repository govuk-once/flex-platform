import { createHash } from "node:crypto";

import { assert, describe, expect, it } from "vitest";

import { OUTCOMES, planRelease } from "../src/plan.js";
import {
  API,
  JOB_TOKEN,
  json,
  network,
  options,
  TOKEN_ISSUED,
} from "./network.ts";

const VERSION = "1.4.2";
const SHA256 = createHash("sha256").update("a bundle").digest("hex");
const ASKED = { version: VERSION, sha256: SHA256 };

const PLANNED = (more: Record<string, unknown> = {}) =>
  json(200, {
    environment: "development",
    domain: "example",
    version: VERSION,
    sha256: SHA256,
    outcome: "release",
    liveVersion: "1.4.1",
    ...more,
  });

describe("planRelease", () => {
  it("asks the API about the bundle and its version, with the token and the body's own hash", async () => {
    const { fetch, sent } = network([TOKEN_ISSUED(), PLANNED()]);

    await expect(planRelease(ASKED, options(fetch))).resolves.toEqual({
      outcome: "release",
      liveVersion: "1.4.1",
    });

    const [, asked] = sent;
    assert(asked?.body !== undefined);
    expect(asked.url).toBe(
      `${API}/environments/development/domains/example/plans`,
    );
    expect(asked.method).toBe("POST");
    expect(JSON.parse(asked.body)).toEqual({
      version: VERSION,
      sha256: SHA256,
    });
    expect(asked.headers).toEqual({
      "content-type": "application/json",
      "x-flex-ci-token": JOB_TOKEN,
      "x-amz-content-sha256": createHash("sha256")
        .update(asked.body)
        .digest("hex"),
    });
    // A redirect would carry the token elsewhere.
    expect(asked.redirect).toBe("error");
  });

  it.each(OUTCOMES)("answers the outcome %s", async (outcome) => {
    const { fetch } = network([TOKEN_ISSUED(), PLANNED({ outcome })]);

    await expect(planRelease(ASKED, options(fetch))).resolves.toMatchObject({
      outcome,
    });
  });

  it("answers no live version where the platform records none", async () => {
    const { fetch } = network([
      TOKEN_ISSUED(),
      PLANNED({ liveVersion: undefined }),
    ]);

    await expect(planRelease(ASKED, options(fetch))).resolves.toEqual({
      outcome: "release",
      liveVersion: undefined,
    });
  });

  it("fails with the API's reason and request ID", async () => {
    const { fetch } = network([
      TOKEN_ISSUED(),
      json(
        409,
        { message: "This environment takes no releases" },
        { "x-correlation-id": "1-6b49d200-97575440147627ab6e7b6276" },
      ),
    ]);

    await expect(planRelease(ASKED, options(fetch))).rejects.toThrow(
      "The pipeline API answered 409: This environment takes no releases (request 1-6b49d200-97575440147627ab6e7b6276)",
    );
  });

  it.each([
    ["another version", { version: "1.4.3" }, "answered for another bundle"],
    ["another bundle", { sha256: "0".repeat(64) }, "another bundle"],
    ["no outcome", { outcome: undefined }, "held no outcome"],
    // Never taken as it is: it goes into the step's output.
    ["an outcome it doesn't give", { outcome: "release\nx=y" }, "no outcome"],
    ["an inherited outcome", { outcome: "toString" }, "held no outcome"],
    ["a live version that isn't one", { liveVersion: "v1" }, "no live version"],
    ["a live version of two lines", { liveVersion: "1.4.1\nx=y" }, "no live"],
    ["a live version that is no text", { liveVersion: 1 }, "no live version"],
  ])("refuses an answer with %s", async (_, more, message) => {
    const { fetch } = network([TOKEN_ISSUED(), PLANNED(more)]);

    await expect(planRelease(ASKED, options(fetch))).rejects.toThrow(message);
  });

  it("refuses an answer that isn't the API's", async () => {
    const { fetch } = network([
      TOKEN_ISSUED(),
      new Response("<html>", { status: 200 }),
    ]);

    await expect(planRelease(ASKED, options(fetch))).rejects.toThrow(
      "answered for another bundle",
    );
  });
});
