import { execFile as execFileCb } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { CALLER_TOKEN_HEADER } from "@repo/platform-contract/headers";
import type * as esbuild from "esbuild";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { unsignedCallerToken } from "../../test/fixtures/test-client.ts";
import { bundleFunction } from "./bundle.ts";

const execFile = promisify(execFileCb);

const ROOT = path.join(import.meta.dirname, "..", "..");

const HANDLER_PATH = path.join(ROOT, "src", "lambda", "handler.ts");

const DOMAIN_PATH = path.join(ROOT, "test", "fixtures", "domain.ts");

let repo: string;

beforeEach(async () => {
  repo = await mkdtemp(path.join(tmpdir(), "flex-bundle-"));
});

afterEach(async () => {
  vi.doUnmock("esbuild");

  await rm(repo, { recursive: true, force: true });
});

const bundle = (domainPath: string) =>
  bundleFunction(domainPath, { handlerPath: HANDLER_PATH, workingDir: repo });

// Writes a domain's module into the repository, and returns its path.
async function domainModule(source: string): Promise<string> {
  const domainPath = path.join(repo, "domain.js");

  await writeFile(domainPath, source);

  return domainPath;
}

describe("bundleFunction", () => {
  // As Lambda runs it: index.js alone, outside the project, in a fresh Node.
  it("answers a request on its own, the same every time", async () => {
    const { code } = await bundle(DOMAIN_PATH);

    expect((await bundle(DOMAIN_PATH)).code).toBe(code);

    await writeFile(path.join(repo, "index.js"), code);

    const event = {
      httpMethod: "GET",
      path: "/v1/todos",
      multiValueHeaders: { [CALLER_TOKEN_HEADER]: [unsignedCallerToken()] },
      requestContext: { requestTimeEpoch: Date.now() },
    };

    const context = `{ awsRequestId: "1", getRemainingTimeInMillis: () => 10000 }`;

    const script = `
      require("./index.js")
        .handler(${JSON.stringify(event)}, ${context})
        .then((result) => process.stderr.write(JSON.stringify(result)));
    `;

    // The function logs to standard output, so the result comes back on standard error.
    const { stderr } = await execFile(process.execPath, ["-e", script], {
      cwd: repo,
      env: { ...process.env, FLEX_ENVIRONMENT: "development" },
    });

    expect(JSON.parse(stderr)).toMatchObject({
      statusCode: 200,
      body: JSON.stringify({ items: [] }),
    });
  });

  it("refuses a domain's module with no default export", async () => {
    const domainPath = await domainModule("export const domain = {};\n");

    await expect(bundle(domainPath)).rejects.toThrow(
      'No matching export in "domain.js" for import "default"',
    );
  });

  it("refuses a second copy of the gateway client", async () => {
    const client = path.join(
      repo,
      "node_modules",
      "@govuk-once",
      "flex-gateway-client",
    );

    await mkdir(client, { recursive: true });

    await writeFile(
      path.join(client, "package.json"),
      JSON.stringify({
        name: "@govuk-once/flex-gateway-client",
        exports: { ".": "./index.js" },
      }),
    );

    await writeFile(path.join(client, "index.js"), "export const x = 1;\n");

    const domainPath = await domainModule(
      'import "@govuk-once/flex-gateway-client";\nexport default {};\n',
    );

    await expect(bundle(domainPath)).rejects.toThrow(
      "The gateway client is installed more than once, at ",
    );
  });

  it("refuses a build with no output", async () => {
    vi.resetModules();
    vi.doMock("esbuild", async (importOriginal) => ({
      ...(await importOriginal<typeof esbuild>()),
      build: () => Promise.resolve({ outputFiles: [], warnings: [] }),
    }));

    const { bundleFunction: bundleWithoutOutput } = await import("./bundle.ts");

    await expect(
      bundleWithoutOutput(DOMAIN_PATH, {
        handlerPath: HANDLER_PATH,
        workingDir: repo,
      }),
    ).rejects.toThrow("The bundle has no output");
  });
});
