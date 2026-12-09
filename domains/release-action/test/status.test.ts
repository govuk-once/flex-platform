import { describe, expect, it } from "vitest";

import {
  releaseState,
  waitForRelease,
  type WaitOptions,
} from "../src/status.js";
import {
  type Answer,
  API,
  JOB_TOKEN,
  json,
  network,
  options as target,
  TOKEN_ISSUED,
  TOKEN_REQUEST_URL,
} from "./network.ts";
import { tokenWith } from "./token.ts";

const RELEASE_ID = "0193a1b2-c3d4-7e5f-8a6b-0123456789ab";
const STATUS_URL = `${API}/environments/development/domains/example/releases/${RELEASE_ID}`;

// A clock that only sleeping moves, so a wait runs at once.
function clock() {
  let time = 0;
  const slept: number[] = [];
  return {
    slept,
    now: () => time,
    sleep: (ms: number) => {
      slept.push(ms);
      time += ms;
      return Promise.resolve();
    },
  };
}

function options(fake: typeof fetch, time = clock()): WaitOptions {
  return {
    ...target(fake, time.now),
    waitMs: 60_000,
    intervalMs: 5_000,
    now: time.now,
    sleep: time.sleep,
  };
}

const STATE = (status: string, more = {}) =>
  json(200, { releaseId: RELEASE_ID, status, ...more });
// GitHub is asked for the token once, then the API each time.
const asked = (...answers: Answer[]): Answer[] => [TOKEN_ISSUED(), ...answers];

describe("releaseState", () => {
  it("asks the API for the release by its ID, with the token and nothing else", async () => {
    const { fetch, sent } = network(asked(STATE("queued")));

    const state = await releaseState(RELEASE_ID, options(fetch));

    expect(state).toEqual({ status: "queued" });
    expect(sent[0]?.url).toBe(
      `${TOKEN_REQUEST_URL}&audience=${encodeURIComponent(API)}`,
    );
    expect(sent[1]).toEqual({
      url: STATUS_URL,
      method: "GET",
      headers: { "x-flex-ci-token": JOB_TOKEN },
      body: undefined,
      // A redirect would carry the token elsewhere.
      redirect: "error",
    });
  });

  it("answers how a release that succeeded went", async () => {
    const { fetch } = network(
      asked(
        STATE("released", {
          functionVersion: "3",
          created: false,
          moved: true,
          attempts: 1,
        }),
      ),
    );

    expect(await releaseState(RELEASE_ID, options(fetch))).toEqual({
      status: "released",
      functionVersion: "3",
      moved: true,
    });
  });

  it("refuses an answer that isn't this release's status", async () => {
    for (const answer of [
      json(200, { releaseId: RELEASE_ID, status: "done" }),
      json(200, { releaseId: RELEASE_ID }),
      json(200, {
        releaseId: "0193a1b2-c3d4-7e5f-8a6b-ffffffffffff",
        status: "released",
      }),
      json(200, []),
      new Response("<html>SYNTHETIC</html>", { status: 200 }),
    ]) {
      const { fetch } = network(asked(answer));

      await expect(
        releaseState(RELEASE_ID, options(fetch)),
      ).rejects.toMatchObject({
        message: "The pipeline API's answer is not this release's status",
      });
    }
  });

  it("leaves out a step or reason that isn't a short code", async () => {
    const { fetch } = network(
      asked(
        STATE("failed", { step: "update-code", reason: "::error::injected" }),
      ),
    );

    expect(await releaseState(RELEASE_ID, options(fetch))).toEqual({
      status: "failed",
      step: "update-code",
    });
  });

  it("fails with the API's reason and request ID", async () => {
    const { fetch } = network(
      asked(
        json(
          404,
          { message: "Not found", type: "client_error" },
          { "x-correlation-id": "1-00000000-000000000000000000000000" },
        ),
      ),
    );

    await expect(releaseState(RELEASE_ID, options(fetch))).rejects.toThrow(
      "The pipeline API answered 404: Not found (request 1-00000000-000000000000000000000000)",
    );
  });
});

describe("waitForRelease", () => {
  it("asks until the release is live", async () => {
    const time = clock();
    const { fetch, sent } = network(
      asked(
        STATE("queued"),
        STATE("releasing"),
        STATE("released", { functionVersion: "3", moved: true }),
      ),
    );

    const state = await waitForRelease(RELEASE_ID, options(fetch, time));

    expect(state).toEqual({
      status: "released",
      functionVersion: "3",
      moved: true,
    });
    expect(sent.map(({ url }) => url)).toEqual([
      expect.stringContaining(TOKEN_REQUEST_URL),
      STATUS_URL,
      STATUS_URL,
      STATUS_URL,
    ]);
    expect(time.slept).toEqual([5_000, 5_000]);
  });

  // A step can take minutes, such as a bundle's scan, so the wait says where the release is.
  it("says where a release under way is, once each time that changes", async () => {
    const lines: string[] = [];
    const { fetch } = network(
      asked(
        STATE("queued"),
        STATE("queued"),
        STATE("releasing"),
        STATE("releasing", { step: "check-scan" }),
        json(500, { message: "Internal server error" }),
        STATE("releasing", { step: "check-scan" }),
        STATE("releasing", { step: "create-function" }),
        STATE("released", { functionVersion: "3", moved: true }),
      ),
    );

    await waitForRelease(RELEASE_ID, {
      ...options(fetch),
      progress: (line) => lines.push(line),
    });

    expect(lines).toEqual([
      "The release is queued",
      "The platform is releasing it",
      "The platform is releasing it, at step check-scan",
      "The platform is releasing it, at step create-function",
    ]);
  });

  it("says nothing of a step that isn't a short code", async () => {
    const lines: string[] = [];
    const { fetch } = network(
      asked(
        STATE("releasing", { step: "check\nscan::error::x" }),
        STATE("released", { functionVersion: "3", moved: true }),
      ),
    );

    await waitForRelease(RELEASE_ID, {
      ...options(fetch),
      progress: (line) => lines.push(line),
    });

    expect(lines).toEqual(["The platform is releasing it"]);
  });

  it("uses a token again until it is about to expire", async () => {
    const time = clock();
    // Good for 70 seconds, so for the first 10: it isn't used in its last minute.
    const token = () => json(200, { value: tokenWith({ exp: 70 }) });
    const { fetch, sent } = network([
      token(),
      STATE("queued"),
      STATE("queued"),
      token(),
      STATE("released", { moved: true }),
    ]);

    await waitForRelease(RELEASE_ID, options(fetch, time));

    expect(sent.map(({ url }) => url)).toEqual([
      expect.stringContaining(TOKEN_REQUEST_URL),
      STATUS_URL,
      STATUS_URL,
      expect.stringContaining(TOKEN_REQUEST_URL),
      STATUS_URL,
    ]);
    expect(time.slept).toEqual([5_000, 5_000]);
  });

  it("answers at once for a version that was already live", async () => {
    const time = clock();
    const { fetch } = network(
      asked(STATE("released", { functionVersion: "3", moved: false })),
    );

    const state = await waitForRelease(RELEASE_ID, options(fetch, time));

    expect(state.moved).toBe(false);
    expect(time.slept).toEqual([]);
  });

  it("asks again after an answer that didn't come", async () => {
    const { fetch } = network([
      // GitHub didn't answer for the token, so the API was never asked.
      new TypeError("fetch failed"),
      ...asked(
        new TypeError("fetch failed: https://shared.example/SYNTHETIC"),
        json(503, { message: "Service unavailable" }),
        new Response("<html>Blocked</html>", { status: 429 }),
        STATE("released", { moved: true }),
      ),
    ]);

    const state = await waitForRelease(RELEASE_ID, options(fetch));

    expect(state.status).toBe("released");
  });

  it("fails at once for a release the platform refused, failed at or gave up", async () => {
    const stopped = [
      [
        STATE("refused", { step: "check-order", reason: "superseded" }),
        "The platform refused the release (step check-order, reason superseded): a later version, or a release asked for later, is live",
      ],
      [
        STATE("refused", { step: "check-bundle", reason: "hash" }),
        "The platform refused the release (step check-bundle, reason hash), and won't try it again",
      ],
      [
        STATE("failed", { step: "update-code", reason: "TooManyRequests" }),
        "The release failed (step update-code, reason TooManyRequests). The platform will try it again later, and this job doesn't wait for that",
      ],
      [
        STATE("abandoned"),
        "The platform gave the release up. Run the pipeline again once the cause is fixed",
      ],
    ] as const;
    for (const [answer, message] of stopped) {
      const time = clock();
      const { fetch } = network(asked(answer));

      await expect(
        waitForRelease(RELEASE_ID, options(fetch, time)),
      ).rejects.toMatchObject({ message });
      expect(time.slept).toEqual([]);
    }
  });

  it("fails at once for an answer that is the API's refusal", async () => {
    const { fetch, sent } = network(
      asked(json(403, { message: "Forbidden", type: "auth_error" })),
    );

    await expect(waitForRelease(RELEASE_ID, options(fetch))).rejects.toThrow(
      "The pipeline API answered 403: Forbidden",
    );
    expect(sent).toHaveLength(2);
  });

  it("stops waiting when the wait is over, and says how the release was", async () => {
    const time = clock();
    // Asked at 0, 5, 10, 15 and 20 seconds: a sixth time would be after the 20 seconds are up.
    const { fetch, sent } = network(
      asked(
        STATE("queued"),
        STATE("releasing"),
        json(500, { message: "Internal server error" }),
        STATE("releasing", { step: "check-scan" }),
        STATE("releasing", { step: "check-scan" }),
      ),
    );

    await expect(
      waitForRelease(RELEASE_ID, {
        ...options(fetch, time),
        waitMs: 20_000,
      }),
    ).rejects.toMatchObject({
      message:
        "The release isn't live after 0 minutes: it is still releasing, at step check-scan. It may yet finish",
    });
    expect(sent).toHaveLength(6);
    expect(time.slept).toEqual([5_000, 5_000, 5_000, 5_000]);
  });

  it("says so when the API never answered", async () => {
    const { fetch } = network(
      asked(
        json(500, { message: "Internal server error" }),
        json(500, { message: "Internal server error" }),
      ),
    );

    await expect(
      waitForRelease(RELEASE_ID, { ...options(fetch), waitMs: 5_000 }),
    ).rejects.toThrow("the pipeline API gave no answer");
  });

  it("never puts the token or a failed request's address in an error", async () => {
    const failures: Answer[][] = [
      asked(json(403, { message: "Forbidden" })),
      asked(
        new TypeError("fetch failed: SYNTHETIC"),
        new TypeError("fetch failed: SYNTHETIC"),
      ),
    ];
    for (const answers of failures) {
      const { fetch } = network(answers);

      await expect(
        waitForRelease(RELEASE_ID, { ...options(fetch), waitMs: 5_000 }),
      ).rejects.toSatisfy(
        (error) =>
          error instanceof Error && !error.message.includes("SYNTHETIC"),
      );
    }
  });
});
