import { describe, expect, it } from "vitest";

import { jobEnvironment, jobTokens } from "../src/token.js";
import {
  API,
  JOB_TOKEN,
  json,
  network,
  REQUEST_TOKEN,
  TOKEN_ISSUED,
  TOKEN_REQUEST_URL,
  tokens,
} from "./network.ts";
import { tokenWith } from "./token.ts";

describe("jobTokens", () => {
  it("asks GitHub for a token made out to the API's address", async () => {
    const { fetch, sent } = network([TOKEN_ISSUED()]);

    expect(await tokens(fetch)()).toBe(JOB_TOKEN);
    expect(sent).toEqual([
      {
        url: `${TOKEN_REQUEST_URL}&audience=${encodeURIComponent(API)}`,
        method: "GET",
        headers: { authorization: `Bearer ${REQUEST_TOKEN}` },
        body: undefined,
        // A redirect would carry what GitHub is asked with elsewhere.
        redirect: "error",
      },
    ]);
  });

  it("answers a token again until its last minute, then asks for another", async () => {
    let time = 0;
    const first = tokenWith({ exp: 300, jti: "first" });
    const second = tokenWith({ exp: 600, jti: "second" });
    const { fetch, sent } = network([
      json(200, { value: first }),
      json(200, { value: second }),
    ]);
    const token = tokens(fetch, () => time);

    expect(await token()).toBe(first);
    time = 239_999;
    expect(await token()).toBe(first);
    expect(sent).toHaveLength(1);

    time = 240_000;
    expect(await token()).toBe(second);
    expect(await token()).toBe(second);
    expect(sent).toHaveLength(2);
  });

  it("never answers again a token that doesn't say when it expires", async () => {
    for (const value of [
      "SYNTHETIC",
      tokenWith({ environment: "development" }),
      tokenWith({ exp: "300" }),
      tokenWith({ exp: null }),
    ]) {
      const { fetch, sent } = network([
        json(200, { value }),
        json(200, { value }),
      ]);
      const token = tokens(fetch, () => 0);

      await token();
      await token();

      expect(sent).toHaveLength(2);
    }
  });

  it("names each token it is issued as a secret, once", async () => {
    const value = tokenWith({ exp: 300 });
    const { fetch } = network([json(200, { value })]);
    const secrets: string[] = [];
    const token = jobTokens({
      api: API,
      tokenRequestUrl: TOKEN_REQUEST_URL,
      tokenRequestToken: REQUEST_TOKEN,
      fetch,
      now: () => 0,
      secret: (issued) => secrets.push(issued),
    });

    await token();
    await token();

    expect(secrets).toEqual([value]);
  });

  it("fails when GitHub issues no token, and keeps none", async () => {
    for (const answer of [
      json(401, { message: "Unauthorized" }),
      json(200, { value: "" }),
      json(200, {}),
      new Response("<html>SYNTHETIC</html>", { status: 200 }),
    ]) {
      const { fetch } = network([answer, TOKEN_ISSUED()]);
      const token = tokens(fetch);

      await expect(token()).rejects.toSatisfy(
        (error) =>
          error instanceof Error && !error.message.includes("SYNTHETIC"),
      );
      expect(await token()).toBe(JOB_TOKEN);
    }
  });

  it("says nothing of a request to GitHub that failed", async () => {
    const { fetch } = network([new TypeError("fetch failed: SYNTHETIC")]);

    await expect(tokens(fetch)()).rejects.toMatchObject({
      message: "GitHub could not be reached for the job's token",
    });
  });
});

describe("jobEnvironment", () => {
  const issued = (value: string) =>
    tokens(network([json(200, { value })]).fetch);

  it("answers the GitHub environment the job's token names", async () => {
    const token = issued(
      tokenWith({ environment: "staging", repository_id: "1" }),
    );

    expect(await jobEnvironment(token)).toBe("staging");
  });

  it("says how to fix a job that runs in no GitHub environment", async () => {
    const token = issued(tokenWith({ repository_id: "1" }));

    await expect(jobEnvironment(token)).rejects.toThrow(
      "The job runs in no GitHub environment. Give the job an `environment`",
    );
  });

  // The name goes into the address the API is asked at.
  it("refuses an environment the platform could not have, and doesn't repeat its name", async () => {
    for (const environment of ["Production", "../production", "a\nb", 1]) {
      const token = issued(tokenWith({ environment }));

      await expect(jobEnvironment(token)).rejects.toMatchObject({
        message:
          "The job's GitHub environment isn't named for one of the platform's, such as `development`",
      });
    }
  });

  it("refuses a token it can't read, and repeats nothing of it", async () => {
    for (const value of ["SYNTHETIC", "SYNTHETIC.SYNTHETIC.SYNTHETIC"]) {
      await expect(jobEnvironment(issued(value))).rejects.toMatchObject({
        message: "GitHub's token could not be read",
      });
    }
  });
});
