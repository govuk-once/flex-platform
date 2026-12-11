import http from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { httpRegistry, tarballsFrom } from "./publish.ts";

const NAME = "@govuk-once/a";

// A registry's document for a package, as it lists these versions.
const documentOf = (tarballs: Record<string, string>, tags = {}) => ({
  name: NAME,
  "dist-tags": tags,
  versions: Object.fromEntries(
    Object.entries(tarballs).map(([version, tarball]) => [
      version,
      { name: NAME, version, dist: { tarball } },
    ]),
  ),
});

describe("tarballsFrom", () => {
  it("is each version published, and where its tarball is", () => {
    const document = documentOf({
      "0.1.0": "https://registry.example/a-0.1.0.tgz",
      "0.2.0-rc.4": "https://registry.example/a-0.2.0-rc.4.tgz",
    });

    expect([...tarballsFrom(document, NAME)]).toEqual([
      ["0.1.0", "https://registry.example/a-0.1.0.tgz"],
      ["0.2.0-rc.4", "https://registry.example/a-0.2.0-rc.4.tgz"],
    ]);
  });

  it("refuses an answer that lists no versions", () => {
    expect(() => tarballsFrom({ error: "not_found" }, NAME)).toThrow(
      `The registry gave no versions for ${NAME}.`,
    );
  });

  it("refuses a version with no tarball", () => {
    const document = { versions: { "0.1.0": { dist: {} } } };

    expect(() => tarballsFrom(document, NAME)).toThrow(
      `The registry gave no tarball for ${NAME}@0.1.0.`,
    );
  });
});

describe("httpRegistry", () => {
  const TOKEN = "SYNTHETIC_TOKEN";
  // A registry on this machine. It answers each path as set, and remembers what it was asked.
  let server: http.Server;
  let url: string;
  let answers: Map<string, { status: number; body: string | Buffer }>;
  let asked: { path: string | undefined; authorization: string | undefined }[];

  beforeEach(async () => {
    answers = new Map();
    asked = [];
    server = http.createServer((request, response) => {
      asked.push({
        path: request.url,
        authorization: request.headers.authorization,
      });
      const answer = answers.get(request.url ?? "");
      response.statusCode = answer?.status ?? 404;
      response.end(answer?.body ?? "{}");
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  const registry = (token: string | undefined = TOKEN) =>
    httpRegistry(url, token, "/nowhere");
  const DOCUMENT = "/@govuk-once%2Fa";
  const hold = (tarballs: Record<string, string>, tags = {}) =>
    answers.set(DOCUMENT, {
      status: 200,
      body: JSON.stringify(documentOf(tarballs, tags)),
    });

  it("lists every version of a package that has only candidates, and so no latest", async () => {
    hold(
      { "0.2.0-rc.4": `${url}/a-4.tgz`, "0.2.0-rc.9": `${url}/a-9.tgz` },
      { rc: "0.2.0-rc.9" },
    );

    expect(await registry().versions(NAME)).toEqual([
      "0.2.0-rc.4",
      "0.2.0-rc.9",
    ]);
    expect(asked).toEqual([
      { path: DOCUMENT, authorization: `Bearer ${TOKEN}` },
    ]);
  });

  it("is no versions for a package that is not there", async () => {
    expect(await registry().versions(NAME)).toEqual([]);
  });

  it("refuses any other answer, such as a refused token", async () => {
    answers.set(DOCUMENT, { status: 401, body: "{}" });

    await expect(registry().versions(NAME)).rejects.toThrow(
      `The registry gave no answer for ${NAME}: 401.`,
    );
  });

  it("asks nothing without a token", async () => {
    await expect(registry("").versions(NAME)).rejects.toThrow(
      "Reading the registry needs a token, in NODE_AUTH_TOKEN.",
    );
    expect(asked).toEqual([]);
  });

  it("downloads a version's tarball, with the token", async () => {
    hold({ "0.2.0-rc.4": `${url}/download/a-4.tgz` });
    const tarball = Buffer.from([0x1f, 0x8b, 0, 255]);
    answers.set("/download/a-4.tgz", { status: 200, body: tarball });

    expect(await registry().tarball(NAME, "0.2.0-rc.4")).toEqual(tarball);
    expect(asked.at(-1)).toEqual({
      path: "/download/a-4.tgz",
      authorization: `Bearer ${TOKEN}`,
    });
  });

  it("refuses a version the registry does not hold, and a tarball it does not serve", async () => {
    hold({ "0.2.0-rc.4": `${url}/download/a-4.tgz` });

    await expect(registry().tarball(NAME, "0.2.0-rc.5")).rejects.toThrow(
      `The registry does not hold ${NAME}@0.2.0-rc.5.`,
    );
    await expect(registry().tarball(NAME, "0.2.0-rc.4")).rejects.toThrow(
      `The registry gave no tarball for ${NAME}@0.2.0-rc.4: 404.`,
    );
  });

  it("never sends the token to an address that is not the registry's", async () => {
    hold({ "0.2.0-rc.4": "http://127.0.0.1:1/a-4.tgz" });

    await expect(registry().tarball(NAME, "0.2.0-rc.4")).rejects.toThrow(
      "http://127.0.0.1:1 is not the registry",
    );
    expect(asked.map(({ path }) => path)).toEqual([DOCUMENT]);
  });
});
