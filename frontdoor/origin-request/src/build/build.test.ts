import { execFile as execFileCb } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { afterEach, describe, expect, it } from "vitest";

import {
  CLIENT_ID,
  ISSUERS,
  originRequestEvent,
  token,
  TRACE_ID,
} from "../../test/helpers.ts";
import type {
  OriginRequestConfig,
  OriginRequestEvent,
} from "../function/types.ts";
import { buildOriginRequestFunction } from "./build.ts";

const execFile = promisify(execFileCb);

// Nothing listens here, so fetching an issuer's keys from it fails at once.
const UNREACHABLE_ISSUER = "https://127.0.0.1:9/eu-west-2_unreachable";

const CONFIG: OriginRequestConfig = {
  issuers: ISSUERS,
  routes: {},
  callerTokenAudience: "flex:sandbox:gateways",
  privateKeysTable: "frontdoor-sandbox-caller-token-private-keys",
  sealingPrivateKeysTable: "frontdoor-sandbox-sealing-private-keys",
  pushIdSecret: "frontdoor-sandbox-push-id-secret",
  mockGateways: null,
};

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

interface Invocation {
  readonly responses: unknown[];
  readonly logs: unknown[];
}

// Runs the bundle as Lambda would: `index.js` alone in a directory outside the workspace, so
// nothing it needs can be resolved from the repository, loaded as CommonJS by a fresh Node.
async function invoke(
  code: string,
  events: readonly OriginRequestEvent[],
): Promise<Invocation> {
  const directory = mkdtempSync(path.join(tmpdir(), "lambda-edge-"));
  directories.push(directory);
  writeFileSync(path.join(directory, "index.js"), code);
  const script = `
    const logs = [];
    console.log = (line) => logs.push(JSON.parse(line));
    const { handler } = require("./index.js");
    (async () => {
      const responses = [];
      const events = JSON.parse(process.argv[1]);
      for (const [i, event] of events.entries()) {
        const context = { awsRequestId: "request-" + i, functionVersion: "3" };
        responses.push(await handler(event, context));
      }
      process.stdout.write(JSON.stringify({ responses, logs }));
    })();
  `;
  const { stdout } = await execFile(
    process.execPath,
    ["-e", script, JSON.stringify(events)],
    {
      cwd: directory,
      env: { AWS_REGION: "eu-west-2", AWS_LAMBDA_FUNCTION_VERSION: "3" },
    },
  );
  return JSON.parse(stdout) as Invocation;
}

function withToken(value: string): OriginRequestEvent {
  return originRequestEvent({
    headers: { authorization: `Bearer ${value}`, "x-correlation-id": TRACE_ID },
  });
}

describe("buildOriginRequestFunction", () => {
  it("needs nothing but Node's builtins", () => {
    const code = buildOriginRequestFunction({ ...CONFIG, routes: {} });

    // A call, not the text of one: the SDK's error messages quote `[require("...")]`.
    const required = [
      ...code.matchAll(/(?<=^|[\s=(,;])require\("([^"]+)"\)/gm),
    ].map(([, name]) => name);
    expect(required.length).toBeGreaterThan(0);
    for (const name of required) {
      expect(builtinModules).toContain(name?.replace(/^node:/, ""));
    }
  });

  it("runs on its own, answering a request without a token", async () => {
    const code = buildOriginRequestFunction({ ...CONFIG, routes: {} });

    const { responses, logs } = await invoke(code, [
      originRequestEvent({ headers: {} }),
    ]);

    expect(responses).toEqual([
      expect.objectContaining({
        status: "401",
        body: '{"message":"Unauthorized","type":"auth_error"}',
      }),
    ]);
    expect(logs).toEqual([
      expect.objectContaining({
        lambdaRequestId: "request-0",
        functionVersion: "3",
        telemetry: expect.objectContaining({
          event: "origin_request_token_missing",
        }) as unknown,
      }),
    ]);
  });

  it("bakes in the issuers it was built with, and fails closed without their keys", async () => {
    const config: OriginRequestConfig = {
      ...CONFIG,
      issuers: [{ issuer: UNREACHABLE_ISSUER, clientIds: [CLIENT_ID] }],
    };
    const code = buildOriginRequestFunction(config);

    const { responses, logs } = await invoke(code, [
      // Trusted by another environment's config, not this one.
      withToken(token()),
      // Trusted here, so its keys are fetched, and can't be.
      withToken(token({ payload: { iss: UNREACHABLE_ISSUER } })),
    ]);

    expect(responses).toEqual([
      expect.objectContaining({ status: "401" }),
      expect.objectContaining({
        status: "500",
        body: '{"message":"Internal server error","type":"server_error"}',
      }),
    ]);
    expect(logs).toEqual([
      expect.objectContaining({
        telemetry: {
          event: "origin_request_token_invalid",
          details: expect.objectContaining({ reason: "issuer" }) as unknown,
        },
      }),
      expect.objectContaining({
        level: "ERROR",
        telemetry: {
          event: "origin_request_failed",
          details: expect.objectContaining({
            keysFetchMs: expect.any(Number) as unknown,
          }) as unknown,
        },
      }),
    ]);
  });

  it("bakes in the caller token's audience, and where its key, the sealing keys and the push ID's secret are", () => {
    const code = buildOriginRequestFunction(CONFIG);

    expect(code).toContain('"frontdoor-sandbox-sealing-private-keys"');
    expect(code).toContain('"flex-sealing"');
    expect(code).toContain('"flex:sandbox:gateways"');
    expect(code).toContain('"frontdoor-sandbox-caller-token-private-keys"');
    expect(code).toContain('"frontdoor-sandbox-push-id-secret"');
  });

  it("bakes in the routes it was built with", () => {
    const code = buildOriginRequestFunction({
      ...CONFIG,
      routes: { udp: "udp.development.flex-domain00.once.service.gov.uk" },
    });

    expect(code).toContain(
      '"udp.development.flex-domain00.once.service.gov.uk"',
    );
  });

  it.each([
    [
      "a domain the CloudFront Function would refuse",
      { "Bad.Name": "a.example" },
    ],
    ["a host that isn't a DNS name", { udp: "https://a.example" }],
    ["a host with one label", { udp: "localhost" }],
  ])("refuses %s", (_, routes) => {
    expect(() => buildOriginRequestFunction({ ...CONFIG, routes })).toThrow(
      /route/,
    );
  });

  it("bakes in who may choose mock gateways, and which", () => {
    const code = buildOriginRequestFunction({
      ...CONFIG,
      mockGateways: { issuer: ISSUERS[0]?.issuer ?? "", gatewayIds: ["udp"] },
    });

    expect(code).toMatch(/gatewayIds: \["udp"\]/);
  });

  it("refuses test users from an issuer it doesn't trust", () => {
    expect(() =>
      buildOriginRequestFunction({
        ...CONFIG,
        mockGateways: { issuer: UNREACHABLE_ISSUER, gatewayIds: ["udp"] },
      }),
    ).toThrow(/is not one the function trusts/);
  });

  it("refuses a gateway that isn't a name a gateway can have", () => {
    expect(() =>
      buildOriginRequestFunction({
        ...CONFIG,
        mockGateways: {
          issuer: ISSUERS[0]?.issuer ?? "",
          gatewayIds: ["udp,dvla"],
        },
      }),
    ).toThrow(/is not a name a gateway can have/);
  });
});
