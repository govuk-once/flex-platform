import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { bundledPackages } from "@repo/rolldown-config";
import { rolldown, type RolldownOutput } from "rolldown";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import manifest from "../package.json" with { type: "json" };
import config from "../rolldown.config.ts";

// What a package's module or declarations import, a bare import included, sorted.
const imported = (source: string) =>
  [
    ...source.matchAll(
      /^\s*(?:import|export)\b(?:[^;"]*?\bfrom)?\s*"([^"]+)"/gm,
    ),
  ]
    .map((match) => match[1] ?? "")
    .toSorted();

describe("the published package", () => {
  let dist: string;
  let built: RolldownOutput;
  const read = (name: string) => readFile(path.join(dist, name), "utf-8");

  beforeAll(async () => {
    dist = await mkdtemp(path.join(os.tmpdir(), "gateway-client-"));
    const { output, ...input } = config;
    const build = await rolldown(input);
    try {
      built = await build.write({ ...(output as object), dir: dist });
    } finally {
      await build.close();
    }
  }, 60_000);

  afterAll(async () => {
    await rm(dist, { recursive: true, force: true });
  });

  it("imports only its peers", async () => {
    expect(imported(await read("index.js"))).toEqual([
      "./invocation.js",
      "@aws-sdk/client-lambda",
    ]);
    expect(imported(await read("invocation.js"))).toEqual(["./context.js"]);
    expect(imported(await read("index.d.ts"))).toEqual([
      "./client.js",
      "./context.js",
    ]);
    expect(imported(await read("client.d.ts"))).toEqual([
      "@aws-sdk/client-lambda",
    ]);
  });

  it("holds no code but its own and the workspace's", () => {
    expect(bundledPackages(built)).toEqual([
      "@govuk-once/flex-gateway-client",
      "@repo/cloudfront-js-utils",
      "@repo/gateway-core",
      "@repo/utils",
    ]);
  });

  // The release packs every file in the directory, whatever the manifest lists.
  it("writes the files its manifest lists, and no others", async () => {
    const { files } = JSON.parse(await read("package.json")) as {
      files: string[];
    };
    expect((await readdir(dist)).toSorted()).toEqual(
      [...files, "package.json"].toSorted(),
    );
  });

  // A domain's unit tests run without the Lambda SDK's client being used, and a mock's call and
  // error are the client's own, so a domain catches one class whichever answered.
  it("builds the mock on the client's own call and error, without the Lambda SDK", async () => {
    const mock = await read("mock.js");

    expect(imported(mock)).toEqual(["./invocation.js"]);
    expect(mock).toMatch(/\bgatewayCall\b.*"\.\/invocation\.js"/);
    expect(await read("index.js")).toMatch(
      /\bGatewayInvocationError\b.*"\.\/invocation\.js"/,
    );
    expect(imported(await read("mock.d.ts"))).toEqual(["./client.js"]);
  });

  it("holds one caller context, which both entries share", async () => {
    expect(imported(await read("caller.js"))).toEqual(["./context.js"]);
    expect(imported(await read("context.js"))).toEqual(["node:async_hooks"]);
    expect(imported(await read("caller.d.ts"))).toEqual(["./context.js"]);
    expect(imported(await read("context.d.ts"))).toEqual([]);
  });

  it("has a manifest of its own, with no dependencies", async () => {
    const published = JSON.parse(await read("package.json")) as Record<
      string,
      unknown
    >;
    expect(published).toEqual({
      name: "@govuk-once/flex-gateway-client",
      version: manifest.version,
      description: manifest.description,
      type: "module",
      exports: {
        ".": { types: "./index.d.ts", default: "./index.js" },
        "./caller": { types: "./caller.d.ts", default: "./caller.js" },
        "./mock": { types: "./mock.d.ts", default: "./mock.js" },
      },
      files: [
        "caller.d.ts",
        "caller.js",
        "client.d.ts",
        "context.d.ts",
        "context.js",
        "index.d.ts",
        "index.js",
        "invocation.js",
        "mock.d.ts",
        "mock.js",
      ],
      sideEffects: false,
      peerDependencies: manifest.peerDependencies,
    });
  });
});
