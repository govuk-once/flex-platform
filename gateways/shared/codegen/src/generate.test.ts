import { execFile as execFileCb } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import type * as FsPromises from "node:fs/promises";
import {
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire, isBuiltin } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

import type * as DynamoDB from "@aws-sdk/client-dynamodb";
import type { EnvelopeResponse } from "@repo/gateway-core";
import { FIXTURE_ERROR_CODES } from "@repo/gateway-mock";
import { GatewayError } from "@repo/gateway-runtime";
import { build as esbuild } from "esbuild";
import { type OutputOptions, rolldown, type RolldownOptions } from "rolldown";
import ts from "typescript";
import {
  afterAll,
  afterEach,
  assert,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { stub } from "../test/fixture/driver.ts";
import { GatewayCheckError } from "./check-gateway.ts";
import { SchemaCompatibilityError } from "./compare-schemas.ts";
import { clientPackageName } from "./emit-client.ts";
import { FixturesError } from "./fixtures.ts";
import { generate } from "./generate.ts";
import {
  BUNDLE_MODULE,
  CLIENT_DIR,
  CLIENT_ENTRY_MODULE,
  CLIENT_MOCK_MODULE,
  CONTRACT_MODULE,
  ENTRY_MODULE,
  FIXTURES_DIR,
  FIXTURES_MODULE,
  GENERATED_DIR,
  MANIFEST_FILE,
  MOCK_CONFIG_MODULE,
  MOCK_DIR,
  PACKAGE_DIR,
  RUNTIME_DIR,
  SCHEDULES_DIR,
  SCHEMAS_DIR,
  VALIDATORS_DIR,
} from "./layout.ts";
import { loadConfig } from "./load-config.ts";
import { versionText } from "./schema-store.ts";

const TARGET = "https://fixture.test";
// Shaped as the runtime requires; nothing is retrieved from it, since the stub driver reads no
// secret. SYNTHETIC account and secret name.
const SECRET_ARN =
  "arn:aws:secretsmanager:eu-west-2:000000000000:secret:fixture-SYNTHETIC";

const execFile = promisify(execFileCb);

// The caller token, as the edge signs it, and the public keys the stand-in DynamoDB client gives.
const TOKEN_KEY = generateKeyPairSync("ed25519");
const TOKEN_KID = "20261106T120000Z";
const TOKEN_AUDIENCE = "flex:sandbox:gateways";
const TOKEN_KEYS_TABLE =
  "arn:aws:dynamodb:eu-west-2:100000000002:table/frontdoor-sandbox-caller-token-public-keys";
const TOKEN_KEYS_ENDPOINT =
  "vpce-0123456789abcdef0-abcdefgh.dynamodb.eu-west-2.vpce.amazonaws.com";

function callerToken(claims: Record<string, unknown> = {}): string {
  const encode = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  const iat = Math.floor(Date.now() / 1000);
  const input = `${encode({ alg: "EdDSA", typ: "JWT", kid: TOKEN_KID })}.${encode(
    {
      pairwiseId: "pairwise-id",
      service: "app",
      pushId: "push-id",
      aud: TOKEN_AUDIENCE,
      iat,
      exp: iat + 60,
      jti: "request-id",
      domain: "domain-a",
      ...claims,
    },
  )}`;
  return `${input}.${sign(null, Buffer.from(input), TOKEN_KEY.privateKey).toString("base64url")}`;
}

// A write that fails part way through a run, which cannot be arranged from outside the
// filesystem. Which write fails is the test's to decide.
const duringWrite: { do: (target: string) => Promise<void> } = {
  do: () => Promise.resolve(),
};

// DynamoDB as the gateway's runtime reaches it, answering a scan of the public keys table with its
// one key, and recording how each client was made and what it was sent.
const dynamodb: { clients: unknown[]; scans: unknown[] } = {
  clients: [],
  scans: [],
};

vi.mock("@aws-sdk/client-dynamodb", async (importOriginal) => {
  const actual = await importOriginal<typeof DynamoDB>();
  return {
    ...actual,
    DynamoDBClient: class {
      constructor(config: unknown) {
        dynamodb.clients.push(config);
      }

      send(command: unknown) {
        assert.instanceOf(command, actual.ScanCommand);
        dynamodb.scans.push(command.input);
        return Promise.resolve({
          Items: [
            {
              keyId: { S: TOKEN_KID },
              publicKey: {
                B: new Uint8Array(
                  TOKEN_KEY.publicKey.export({ format: "der", type: "spki" }),
                ),
              },
              activeFrom: { N: "0" },
            },
          ],
        });
      }
    },
  };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return {
    ...actual,
    writeFile: async (
      target: Parameters<typeof FsPromises.writeFile>[0],
      data: Parameters<typeof FsPromises.writeFile>[1],
    ) => {
      if (typeof target === "string") await duringWrite.do(target);
      return actual.writeFile(target, data);
    },
  };
});

afterEach(() => {
  duringWrite.do = () => Promise.resolve();
});

// A gateway of the test's own, written where a configuration module resolves what it imports:
// generation reads the directory, so a case that needs a configuration writes one.
// A case's versions are its own data; this derivation answers with the latest of them.
const DERIVE_LATEST = new URL("../test/derive-latest.ts", import.meta.url).href;

const STUB_DRIVER = `{
  type: "stub",
  createExecutor: () => Promise.reject(new Error("no executor")),
  deriveSchemasModule: ${JSON.stringify(DERIVE_LATEST)},
}`;

const gatewayModule = (operations: string, driverExtra = "") => `
export default {
  id: "generated",
  driver: { ...${STUB_DRIVER}${driverExtra} },
  operations: ${operations},
};
`;

// A gateway's schemas as its first version holds them.
const schemasVersion = (operations: object): string =>
  versionText({ operations });

const CREATE_USER_SCHEMAS = {
  createUser: {
    input: {
      type: "object",
      properties: { email: { type: "string" } },
      required: ["email"],
    },
    outcomes: { created: { type: "object" } },
  },
};

// The same operation described differently, so the output of one run can be told from another's.
const RENAMED_SCHEMAS = {
  createUser: {
    input: {
      type: "object",
      properties: { postcode: { type: "string" } },
      required: ["postcode"],
    },
    outcomes: { created: { type: "object" } },
  },
};

const FIRST_VERSION = path.join(SCHEMAS_DIR, "0001.json");

// Every case's gateway has the one operation, whose outcome takes any object.
const CREATE_USER_FIXTURE = path.join(FIXTURES_DIR, "createUser.json");

async function writeGateway(
  dir: string,
  config: string,
  schemas: string,
): Promise<void> {
  await writeFile(path.join(dir, "gateway.config.ts"), config);
  await mkdir(path.join(dir, SCHEMAS_DIR), { recursive: true });
  await writeFile(path.join(dir, FIRST_VERSION), schemas);
  await mkdir(path.join(dir, FIXTURES_DIR), { recursive: true });
  await writeFile(
    path.join(dir, CREATE_USER_FIXTURE),
    JSON.stringify({ default: { outcome: "created", data: {} } }),
  );
}

describe("generate", () => {
  let tmp: string;

  beforeEach(async () => {
    // Under this package rather than the system temp directory: what a gateway's modules import
    // resolves from here, and node_modules is ignored by git.
    tmp = await mkdtemp(
      path.join(import.meta.dirname, "..", "node_modules", ".generate-"),
    );
  });

  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  const generated = () => path.join(tmp, GENERATED_DIR);
  const contractPath = () =>
    path.join(generated(), CLIENT_DIR, CONTRACT_MODULE);

  it("emits nothing when the configuration and the schemas disagree", async () => {
    // A mismatch is a generation failure. Emitting part of the output would leave a gateway
    // that builds and dispatches to validators that do not match it.
    await writeGateway(
      tmp,
      gatewayModule("{ other: {} }"),
      schemasVersion(CREATE_USER_SCHEMAS),
    );

    await expect(generate(tmp)).rejects.toThrow(GatewayCheckError);
    await expect(readdir(generated())).rejects.toThrow();
  });

  it("refuses an id that can't name the gateway before touching the last run's output", async () => {
    await writeGateway(
      tmp,
      gatewayModule("{ createUser: {} }"),
      schemasVersion(CREATE_USER_SCHEMAS),
    );
    await generate(tmp);
    const before = await readFile(contractPath(), "utf-8");

    await writeFile(
      path.join(tmp, "gateway.config.ts"),
      gatewayModule("{ createUser: {} }").replace(
        'id: "generated"',
        'id: "Not An Id */"',
      ),
    );

    await expect(generate(tmp)).rejects.toThrow(
      'The gateway id "Not An Id */" must be',
    );
    expect(await readFile(contractPath(), "utf-8")).toBe(before);
  }, 60_000);

  it("emits nothing when the driver rejects an operation", async () => {
    await writeGateway(
      tmp,
      gatewayModule(
        "{ createUser: {} }",
        ', checkSchemas: () => ["the driver disagrees"]',
      ),
      schemasVersion(CREATE_USER_SCHEMAS),
    );

    await expect(generate(tmp)).rejects.toThrow(/the driver disagrees/);
    await expect(readdir(generated())).rejects.toThrow();
  });

  it("emits nothing when an operation has no fixture, or one its schemas refuse", async () => {
    await writeGateway(
      tmp,
      gatewayModule("{ createUser: {} }"),
      schemasVersion(CREATE_USER_SCHEMAS),
    );
    await rm(path.join(tmp, CREATE_USER_FIXTURE));

    await expect(generate(tmp)).rejects.toThrow(FixturesError);
    await expect(generate(tmp)).rejects.toThrow(
      /fixtures\/createUser\.json is missing/,
    );

    await writeFile(
      path.join(tmp, CREATE_USER_FIXTURE),
      JSON.stringify({ default: { outcome: "created", data: "a string" } }),
    );

    await expect(generate(tmp)).rejects.toThrow(
      /default\.data is not what outcome "created" may hold/,
    );
    await expect(readdir(generated())).rejects.toThrow();
  });

  it("fails when the configuration imports the module that derives its schemas", async () => {
    await writeGateway(
      tmp,
      `import derive from ${JSON.stringify(fileURLToPath(DERIVE_LATEST))};
      export const used = derive;
      ${gatewayModule("{ createUser: {} }")}`,
      schemasVersion(CREATE_USER_SCHEMAS),
    );

    await expect(generate(tmp)).rejects.toThrow("derives the driver's schemas");
  });

  it("fails when a schedule's script imports the module that derives the schemas", async () => {
    // The gateway's own bundle leaves the script out, so only the schedule's can fail.
    await mkdir(path.join(tmp, "schedules"));
    await writeFile(
      path.join(tmp, "schedules", "tidy.ts"),
      `import derive from ${JSON.stringify(fileURLToPath(DERIVE_LATEST))};
      export default () => Promise.resolve(void derive);`,
    );
    await writeGateway(
      tmp,
      `import tidy from "./schedules/tidy.ts";
      ${gatewayModule("{ createUser: {} }").replace(
        "operations:",
        'schedules: { tidy: { description: "Tidies", schedule: "cron(0 3 * * ? *)", run: tidy } },\n  operations:',
      )}`,
      schemasVersion(CREATE_USER_SCHEMAS),
    );

    await expect(generate(tmp)).rejects.toThrow("derives the driver's schemas");
  });

  it("generates from the latest version when each follows the one before it safely", async () => {
    await writeGateway(
      tmp,
      gatewayModule("{ createUser: {} }"),
      schemasVersion(CREATE_USER_SCHEMAS),
    );
    // The same input, with a field a caller may now leave out.
    await writeFile(
      path.join(tmp, SCHEMAS_DIR, "0002.json"),
      schemasVersion({
        createUser: {
          ...CREATE_USER_SCHEMAS.createUser,
          input: { ...CREATE_USER_SCHEMAS.createUser.input, required: [] },
        },
      }),
    );

    await generate(tmp);

    expect(await readFile(contractPath(), "utf-8")).toContain(
      "readonly email?: string",
    );
  });

  it("describes each operation in the contract as the configuration describes it", async () => {
    await writeGateway(
      tmp,
      gatewayModule('{ createUser: { description: "Creates a user record" } }'),
      schemasVersion(CREATE_USER_SCHEMAS),
    );

    await generate(tmp);

    expect(await readFile(contractPath(), "utf-8")).toContain(
      "/** Creates a user record */\nexport type CreateUserInput",
    );
  });

  it("leaves an operation's bound fields out of the contract", async () => {
    await writeGateway(
      tmp,
      gatewayModule('{ createUser: { secure: { email: "pairwiseId" } } }'),
      schemasVersion(CREATE_USER_SCHEMAS),
    );

    await generate(tmp);

    const contract = await readFile(contractPath(), "utf-8");
    expect(contract).toContain("export type CreateUserInput");
    expect(contract).not.toContain("email");
  });

  it("emits nothing when a version breaks the one before it", async () => {
    // A caller written against the first version sends `email`, which the second has no field
    // for. The configuration agrees with the second, so nothing else would refuse it.
    await writeGateway(
      tmp,
      gatewayModule("{ createUser: {} }"),
      schemasVersion(CREATE_USER_SCHEMAS),
    );
    await writeFile(
      path.join(tmp, SCHEMAS_DIR, "0002.json"),
      schemasVersion(RENAMED_SCHEMAS),
    );

    const run = generate(tmp);
    await expect(run).rejects.toThrow(SchemaCompatibilityError);
    await expect(run).rejects.toThrow(
      /0001 -> 0002: operations\.createUser\.input\.properties\.email: was removed/,
    );
    await expect(readdir(generated())).rejects.toThrow();
  });

  it("reads the configuration as it is on disk, not as a run before it was", async () => {
    // Node caches a module by URL, so a configuration already imported in this process would
    // otherwise be read from memory while esbuild bundles what the file says now.
    await writeGateway(
      tmp,
      gatewayModule("{ createUser: {} }"),
      schemasVersion(CREATE_USER_SCHEMAS),
    );
    await loadConfig(tmp);

    await writeFile(
      path.join(tmp, "gateway.config.ts"),
      gatewayModule("{ somethingElse: {} }"),
    );

    await expect(generate(tmp)).rejects.toThrow(GatewayCheckError);
    await expect(readdir(generated())).rejects.toThrow();
  });

  it("generates from the schemas as they are, not as a run before it read them", async () => {
    // The validators and the contract are generated from the latest version, which is parsed
    // from the file each time: a second run in this process must not describe what the first read.
    await writeGateway(
      tmp,
      gatewayModule("{ createUser: {} }"),
      schemasVersion(CREATE_USER_SCHEMAS),
    );
    await generate(tmp);
    expect(await readFile(contractPath(), "utf-8")).toContain(
      "readonly email: string",
    );

    await writeGateway(
      tmp,
      gatewayModule("{ createUser: {} }"),
      schemasVersion(RENAMED_SCHEMAS),
    );
    await generate(tmp);

    const contract = await readFile(contractPath(), "utf-8");
    expect(contract).toContain("readonly postcode: string");
    expect(contract).not.toContain("readonly email");
  }, 60_000);
});

describe("the generated gateway", () => {
  const fixtureDir = path.join(import.meta.dirname, "..", "test", "fixture");
  const outDir = path.join(fixtureDir, GENERATED_DIR);
  const contract = path.join(outDir, CLIENT_DIR, CONTRACT_MODULE);
  const bundlePath = path.join(outDir, RUNTIME_DIR, BUNDLE_MODULE);
  const packageDir = path.join(outDir, CLIENT_DIR, PACKAGE_DIR);
  const schedulesDir = path.join(outDir, SCHEDULES_DIR);
  const scheduleBundlePath = path.join(schedulesDir, "tidy", BUNDLE_MODULE);

  interface LambdaContext {
    getRemainingTimeInMillis(): number;
  }

  const TRACE_ID = "1-6756f1a0-5d3a9c0e7b2f41d8a6c4e913";

  const CALL_ID = "0d7e1c5a-3b8f-4e2a-9c61-f5a2d7b40e18";

  let handler: (
    event: unknown,
    context: LambdaContext,
  ) => Promise<EnvelopeResponse>;
  let bundle: string;
  let scheduleBundle: string;
  let clientModule: string;
  let clientDeclarations: string;

  const call = (
    operation: string,
    input: unknown,
    claims: Record<string, unknown> = {},
  ) => ({
    operation,
    input,
    secure: { token: callerToken(claims) },
  });

  const context: LambdaContext = { getRemainingTimeInMillis: () => 30_000 };

  beforeAll(async () => {
    // What the CLI does, on a gateway of this package's own.
    await generate(fixtureDir);

    // The deployment, as the platform supplies it: the entry point reads it while it loads.
    vi.stubEnv("FLEX_ENVIRONMENT", "development");
    vi.stubEnv("AWS_LAMBDA_FUNCTION_VERSION", "7");
    vi.stubEnv("FLEX_UPSTREAM_TARGET", TARGET);
    vi.stubEnv("FLEX_UPSTREAM_SECRET_ARN", SECRET_ARN);
    vi.stubEnv("AWS_REGION", "eu-west-2");
    vi.stubEnv("FLEX_CALLER_TOKEN_KEYS_TABLE", TOKEN_KEYS_TABLE);
    vi.stubEnv("FLEX_CALLER_TOKEN_KEYS_ENDPOINT", TOKEN_KEYS_ENDPOINT);
    vi.stubEnv("FLEX_CALLER_TOKEN_AUDIENCE", TOKEN_AUDIENCE);
    vi.stubEnv("AWS_ACCESS_KEY_ID", "SYNTHETIC_ACCESS_KEY");
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "SYNTHETIC_SECRET");

    bundle = await readFile(bundlePath, "utf-8");
    scheduleBundle = await readFile(scheduleBundlePath, "utf-8");
    clientModule = await readFile(path.join(packageDir, "index.js"), "utf-8");
    clientDeclarations = await readFile(
      path.join(packageDir, "index.d.ts"),
      "utf-8",
    );
    // The generated module, loaded as the platform loads the bundle's entry point. The
    // specifier is built rather than written, so nothing typechecked imports generated code.
    const entryModule = [
      "../test/fixture",
      GENERATED_DIR,
      RUNTIME_DIR,
      ENTRY_MODULE,
    ].join("/");
    const entry = (await import(entryModule)) as { handler: typeof handler };
    handler = entry.handler;
  }, 60_000);

  afterAll(() => {
    vi.unstubAllEnvs();
  });

  it("keeps what the gateway runs apart from what a caller imports", async () => {
    const listing = async (...segments: string[]) =>
      (await readdir(path.join(outDir, ...segments))).toSorted();

    expect(await listing()).toEqual(
      [CLIENT_DIR, MOCK_DIR, RUNTIME_DIR, SCHEDULES_DIR].toSorted(),
    );
    expect(await listing(SCHEDULES_DIR)).toEqual(
      [MANIFEST_FILE, "tidy"].toSorted(),
    );
    expect(await listing(SCHEDULES_DIR, "tidy")).toEqual(
      [ENTRY_MODULE, BUNDLE_MODULE].toSorted(),
    );
    expect(await listing(RUNTIME_DIR)).toEqual(
      [ENTRY_MODULE, BUNDLE_MODULE, VALIDATORS_DIR].toSorted(),
    );
    expect(await listing(MOCK_DIR)).toEqual(
      [
        MOCK_CONFIG_MODULE,
        FIXTURES_MODULE,
        ENTRY_MODULE,
        BUNDLE_MODULE,
      ].toSorted(),
    );
    expect(await listing(RUNTIME_DIR, VALIDATORS_DIR)).toEqual([
      "index.js",
      "schemas.js",
    ]);
    expect(await listing(CLIENT_DIR)).toEqual(
      [
        CONTRACT_MODULE,
        CLIENT_ENTRY_MODULE,
        CLIENT_MOCK_MODULE,
        PACKAGE_DIR,
      ].toSorted(),
    );
    expect(await listing(CLIENT_DIR, PACKAGE_DIR)).toEqual([
      "answers.d.ts",
      "index.d.ts",
      "index.js",
      "mock.d.ts",
      "mock.js",
      "package.json",
    ]);
  });

  it("fails a run whose output cannot be written, and the next replaces what it left", async () => {
    // The contract is written after the bundle, so this is a run that fails once it was built.
    duringWrite.do = (target) =>
      target.endsWith(CONTRACT_MODULE)
        ? Promise.reject(new Error("write refused"))
        : Promise.resolve();
    await expect(generate(fixtureDir)).rejects.toThrow("write refused");
    await expect(readFile(contract, "utf-8")).rejects.toThrow();

    duringWrite.do = () => Promise.resolve();
    await generate(fixtureDir);
    expect(await readFile(contract, "utf-8")).toContain("// GENERATED FILE.");
    expect(await readFile(bundlePath, "utf-8")).toBe(bundle);
  }, 60_000);

  it("produces the same bundle from the same input, wherever it is run from", async () => {
    // In a process of its own: esbuild keeps the working directory it was loaded in.
    const script = `
      const { generate } = await import(${JSON.stringify(pathToFileURL(path.join(import.meta.dirname, "generate.ts")).href)});
      await generate(${JSON.stringify(fixtureDir)});
    `;
    await execFile(
      process.execPath,
      [
        "--import",
        import.meta.resolve("tsx"),
        "--input-type=module",
        "-e",
        script,
      ],
      { cwd: os.tmpdir() },
    );

    expect(await readFile(bundlePath, "utf-8")).toBe(bundle);
    expect(await readFile(scheduleBundlePath, "utf-8")).toBe(scheduleBundle);
    expect(await readFile(path.join(packageDir, "index.js"), "utf-8")).toBe(
      clientModule,
    );
    expect(await readFile(path.join(packageDir, "index.d.ts"), "utf-8")).toBe(
      clientDeclarations,
    );
  }, 60_000);

  it.each([
    ["the gateway's", () => bundle],
    ["a schedule's", () => scheduleBundle],
  ])("bundles everything but Node's own builtins in %s", (_label, read) => {
    // A gateway that cannot be bundled fails generation, and nothing but a builtin is left for
    // the platform to resolve: what the deployment runs is the version the lockfile pinned.
    const built = read();
    const imported = [
      ...built.matchAll(/^\s*(?:import|export)\b[^;]*?from\s+"([^"]+)"/gm),
    ]
      .map((match) => match[1] ?? "")
      .filter((specifier) => !isBuiltin(specifier));

    expect(built.startsWith("// GENERATED FILE.")).toBe(true);
    expect(imported).toEqual([]);
    expect(built).toMatch(/export\s*\{[^}]*\bhandler\b/);
  });

  describe("its schedules", () => {
    it("lists each in the manifest, with every default applied", async () => {
      const manifest: unknown = JSON.parse(
        await readFile(path.join(schedulesDir, MANIFEST_FILE), "utf-8"),
      );
      expect(manifest).toEqual({
        schedules: [
          {
            name: "tidy",
            description: "Logs that it ran",
            schedule: "cron(0 3 * * ? *)",
            timeoutSeconds: 60,
            secret: "none",
            daily: true,
          },
        ],
      });
    });

    it("bundles each schedule's script without the configuration, and the gateway without the script", () => {
      expect(scheduleBundle).toContain("The fixture's schedule ran");
      // The schedule's description is in the configuration alone, and the answer in the
      // fixture's driver alone.
      expect(scheduleBundle).not.toContain("Logs that it ran");
      expect(scheduleBundle).not.toContain("fixture-request");
      expect(bundle).toContain("Logs that it ran");
      expect(bundle).not.toContain("The fixture's schedule ran");
    });

    it("starts under plain Node with its own target and environment alone, and runs its script", async () => {
      // The deployed artifact, as the platform runs it, in an environment holding nothing of the
      // gateway's: no upstream target, no secret and no caller token's keys.
      const script = `
        const { handler } = await import(${JSON.stringify(pathToFileURL(scheduleBundlePath).href)});
        await handler({}, { awsRequestId: "run-1", functionVersion: "$LATEST", getRemainingTimeInMillis: () => 30000 });
      `;

      const { stdout } = await execFile(
        process.execPath,
        ["--input-type=module", "-e", script],
        {
          env: {
            PATH: process.env.PATH,
            FLEX_ENVIRONMENT: "development",
            FLEX_SCHEDULE_TARGET: "https://schedule.test",
          },
        },
      );
      const lines = stdout
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>);

      expect(lines.map(({ msg }) => msg)).toEqual([
        "Schedule run started",
        "The fixture's schedule ran",
        "Schedule run finished",
      ]);
      expect(lines[0]).toMatchObject({
        name: "fixture",
        environment: "development",
        schedule: "tidy",
        lambdaRequestId: "run-1",
        functionVersion: "$LATEST",
      });
    }, 60_000);
  });

  it("starts under plain Node and answers an invocation", async () => {
    // The deployed artifact, run as the platform runs it: a fresh Node process loading the
    // bundle, which reads the environment and builds the handler as it loads. Importing the
    // entry point instead would not catch what only the bundle has, such as a bundled
    // dependency reaching for `require`. Nothing stands in for DynamoDB here, so the call
    // carries no token, and is answered before any key is read.
    const script = `
      process.env.FLEX_ENVIRONMENT = "development";
      process.env.AWS_LAMBDA_FUNCTION_VERSION = "7";
      process.env.FLEX_UPSTREAM_TARGET = ${JSON.stringify(TARGET)};
      process.env.FLEX_UPSTREAM_SECRET_ARN = ${JSON.stringify(SECRET_ARN)};
      process.env.AWS_REGION = "eu-west-2";
      process.env.FLEX_CALLER_TOKEN_KEYS_TABLE = ${JSON.stringify(TOKEN_KEYS_TABLE)};
      process.env.FLEX_CALLER_TOKEN_KEYS_ENDPOINT = ${JSON.stringify(TOKEN_KEYS_ENDPOINT)};
      process.env.FLEX_CALLER_TOKEN_AUDIENCE = ${JSON.stringify(TOKEN_AUDIENCE)};
      process.env.AWS_ACCESS_KEY_ID = "SYNTHETIC_ACCESS_KEY";
      process.env.AWS_SECRET_ACCESS_KEY = "SYNTHETIC_SECRET";
      const { handler } = await import(${JSON.stringify(pathToFileURL(bundlePath).href)});
      const response = await handler(
        ${JSON.stringify({ operation: "createUser", input: { payload: { email: "a@b.test" } } })},
        {
          getRemainingTimeInMillis: () => 30000,
          clientContext: ${JSON.stringify({ custom: { traceId: TRACE_ID, callId: CALL_ID } })},
          awsRequestId: "lambda-request-id",
          functionVersion: "7",
        },
      );
      // Marked, because the handler logs its own line to stdout.
      console.log("RESPONSE " + JSON.stringify(response));
    `;

    const { stdout } = await execFile(process.execPath, [
      "--input-type=module",
      "-e",
      script,
    ]);
    const answer = stdout
      .split("\n")
      .find((line) => line.startsWith("RESPONSE "));

    expect(answer).toBe(
      `RESPONSE ${JSON.stringify({ ok: false, error: { code: "UNAUTHENTICATED" } })}`,
    );

    // What the invocation and its caller said of the call reaches the gateway's line.
    const logged: unknown = JSON.parse(
      stdout.split("\n").find((line) => line.includes('"telemetry":')) ?? "",
    );

    expect(logged).toMatchObject({
      gateway: "fixture",
      environment: "development",
      traceId: TRACE_ID,
      callId: CALL_ID,
      lambdaRequestId: "lambda-request-id",
      functionVersion: "7",
      telemetry: { event: "gateway_call_refused" },
    });
  });

  it("reads the caller token's keys from the table, at the endpoint's own name, over HTTPS", async () => {
    await handler(
      call("createUser", { payload: { email: "a@b.test" } }),
      context,
    );

    expect(dynamodb.clients).toEqual([
      expect.objectContaining({
        region: "eu-west-2",
        endpoint: `https://${TOKEN_KEYS_ENDPOINT}`,
      }),
    ]);
    expect(dynamodb.scans).toContainEqual({ TableName: TOKEN_KEYS_TABLE });
  });

  it("gives the driver the deployment the entry point read", () => {
    expect(stub.options?.target).toBe(TARGET);
  });

  it("dispatches a valid request and returns the driver's outcome", async () => {
    const seen: unknown[] = [];
    stub.execute = (_ctx, operation, input) => {
      seen.push({ operation, input });
      return Promise.resolve({ outcome: "created", data: { id: "u-1" } });
    };

    await expect(
      handler(call("createUser", { payload: { email: "a@b.test" } }), context),
    ).resolves.toEqual({ ok: true, outcome: "created", data: { id: "u-1" } });
    expect(seen).toEqual([
      { operation: "createUser", input: { payload: { email: "a@b.test" } } },
    ]);
  });

  it("returns what the driver reported beside a failure, validated as the gateway declares it", async () => {
    stub.execute = (ctx) => {
      ctx.meta("requestId", "req-1");
      ctx.meta("undeclared", "never returned");
      return Promise.reject(
        new GatewayError("UPSTREAM_ERROR", "upstream said 500"),
      );
    };
    await expect(
      handler(call("createUser", { payload: { email: "a@b.test" } }), context),
    ).resolves.toEqual({
      ok: false,
      error: { code: "UPSTREAM_ERROR" },
      meta: { requestId: "req-1" },
    });

    // The generated validator decides: what it refuses is left out, and the call still answers.
    // The schema's bounds are kept as written, so a string past its `maxLength` is refused too.
    for (const refused of [42, "x".repeat(65)]) {
      stub.execute = (ctx) => {
        ctx.meta("requestId", refused);
        return Promise.resolve({ outcome: "created", data: { id: "u-1" } });
      };
      await expect(
        handler(
          call("createUser", { payload: { email: "a@b.test" } }),
          context,
        ),
      ).resolves.toEqual({ ok: true, outcome: "created", data: { id: "u-1" } });
    }
    stub.execute = (ctx) => {
      ctx.meta("requestId", "x".repeat(64));
      return Promise.resolve({ outcome: "created", data: { id: "u-1" } });
    };
    await expect(
      handler(call("createUser", { payload: { email: "a@b.test" } }), context),
    ).resolves.toMatchObject({ meta: { requestId: "x".repeat(64) } });
  });

  it("rejects input the generated validators refuse", async () => {
    stub.execute = () => Promise.reject(new Error("the driver must not run"));

    await expect(
      handler(call("createUser", { payload: {} }), context),
    ).resolves.toEqual({ ok: false, error: { code: "INVALID_INPUT" } });
  });

  it("rejects an outcome the generated validators refuse", async () => {
    stub.execute = () =>
      Promise.resolve({ outcome: "created", data: { wrong: "shape" } });

    await expect(
      handler(call("createUser", { payload: { email: "a@b.test" } }), context),
    ).resolves.toEqual({
      ok: false,
      error: { code: "UPSTREAM_CONTRACT_VIOLATION" },
    });
  });

  it("rejects an operation the gateway does not define", async () => {
    stub.execute = () => Promise.reject(new Error("the driver must not run"));

    await expect(handler(call("deleteUser", {}), context)).resolves.toEqual({
      ok: false,
      error: { code: "OPERATION_NOT_FOUND" },
    });
  });

  it("takes the deadline from the invocation", async () => {
    stub.execute = (ctx) =>
      ctx.upstream(() =>
        Promise.resolve({ outcome: "created", data: { id: "u-1" } }),
      );

    // An exhausted budget stops the request before the driver reaches its upstream.
    await expect(
      handler(call("createUser", { payload: { email: "a@b.test" } }), {
        getRemainingTimeInMillis: () => 0,
      }),
    ).resolves.toEqual({ ok: false, error: { code: "UPSTREAM_TIMEOUT" } });
  });

  it("refuses a test user who chose its mock, rather than answer from the upstream", async () => {
    const input = { payload: { email: "a@b.test" } };
    await expect(
      handler(
        call("createUser", input, { mockGateways: ["fixture"] }),
        context,
      ),
    ).resolves.toEqual({ ok: false, error: { code: "UNAUTHENTICATED" } });
  });

  describe("its mock", () => {
    const mockDir = path.join(outDir, MOCK_DIR);
    let mock: typeof handler;
    let mockBundle: string;

    // A test user's call that chooses this gateway's mock, as the edge signs it.
    const chosen = (operation: string, input: unknown) =>
      call(operation, input, { mockGateways: ["fixture"] });

    // Built rather than written, as the entry point's specifier is above.
    const generatedModule = async (file: string) =>
      (await import(
        ["../test/fixture", GENERATED_DIR, MOCK_DIR, file].join("/")
      )) as Record<string, unknown>;

    beforeAll(async () => {
      const entry = await generatedModule(ENTRY_MODULE);
      assert.isFunction(entry.handler);
      mock = entry.handler as typeof handler;
      mockBundle = await readFile(path.join(mockDir, BUNDLE_MODULE), "utf-8");
      // The driver never answers for the mock. If it did, these tests would see its answers.
      stub.execute = () => Promise.reject(new Error("the driver must not run"));
    });

    it("answers with the fixture's default, as the caller, and reports its meta", async () => {
      await expect(
        mock(chosen("createUser", { payload: { email: "a@b.test" } }), context),
      ).resolves.toEqual({
        ok: true,
        outcome: "created",
        // The fixture refers to the caller token's pairwiseId.
        data: { id: "pairwise-id" },
        meta: { requestId: "mock-request-0001" },
      });
    });

    it("answers with the first case the input matches", async () => {
      await expect(
        mock(
          chosen("createUser", { payload: { email: "alice@example.test" } }),
          context,
        ),
      ).resolves.toEqual({
        ok: true,
        outcome: "created",
        data: { id: "mock-alice" },
      });
      await expect(
        mock(
          chosen("createUser", { payload: { email: "taken@example.test" } }),
          context,
        ),
      ).resolves.toEqual({
        ok: false,
        error: { code: "UPSTREAM_REJECTED" },
        meta: { requestId: "mock-request-0002" },
      });
    });

    it("answers as the caller token chooses, by a code or a named answer", async () => {
      const choosing = (createUser: string) =>
        call(
          "createUser",
          { payload: { email: "a@b.test" } },
          {
            mockGateways: ["fixture"],
            mockAnswers: { fixture: { createUser } },
          },
        );

      await expect(mock(choosing("mock-named"), context)).resolves.toEqual({
        ok: true,
        outcome: "created",
        data: { id: "mock-named" },
      });
      await expect(mock(choosing("UPSTREAM_ERROR"), context)).resolves.toEqual({
        ok: false,
        error: { code: "UPSTREAM_ERROR" },
      });
      await expect(mock(choosing("mock-other"), context)).resolves.toEqual({
        ok: false,
        error: { code: "UNAUTHENTICATED" },
      });
    });

    it("refuses what the gateway refuses, before any fixture is read", async () => {
      await expect(
        mock(chosen("createUser", { payload: {} }), context),
      ).resolves.toEqual({ ok: false, error: { code: "INVALID_INPUT" } });
      await expect(mock(chosen("deleteUser", {}), context)).resolves.toEqual({
        ok: false,
        error: { code: "OPERATION_NOT_FOUND" },
      });
      await expect(
        mock(
          {
            operation: "createUser",
            input: { payload: { email: "a@b.test" } },
          },
          context,
        ),
      ).resolves.toEqual({ ok: false, error: { code: "UNAUTHENTICATED" } });
    });

    it("refuses a caller whose token doesn't choose it, as a real user's never does", async () => {
      const input = { payload: { email: "a@b.test" } };
      await expect(mock(call("createUser", input), context)).resolves.toEqual({
        ok: false,
        error: { code: "UNAUTHENTICATED" },
      });
      await expect(
        mock(call("createUser", input, { mockGateways: ["other"] }), context),
      ).resolves.toEqual({ ok: false, error: { code: "UNAUTHENTICATED" } });
    });

    it("holds what the runtime reads from the configuration, and nothing else", async () => {
      const config = await loadConfig(fixtureDir);

      expect((await generatedModule(MOCK_CONFIG_MODULE)).default).toEqual({
        id: "fixture",
        policy: config.policy,
        operations: { createUser: { log: { input: ["payload.email"] } } },
      });
    });

    it("bundles neither the configuration nor its driver", () => {
      const imported = [
        ...mockBundle.matchAll(
          /^\s*(?:import|export)\b[^;]*?from\s+"([^"]+)"/gm,
        ),
      ]
        .map((match) => match[1] ?? "")
        .filter((specifier) => !specifier.startsWith("node:"));

      expect(imported).toEqual([]);
      expect(mockBundle).toMatch(/export\s*\{[^}]*\bhandler\b/);
      // Both appear in the stub driver and the configuration, and nowhere in the runtime.
      expect(mockBundle).not.toContain("deriveSchemasModule");
      expect(mockBundle).not.toContain("defineGateway");
      expect(bundle).toContain("deriveSchemasModule");
    });
  });

  describe("its client package", () => {
    const name = clientPackageName("fixture");
    const sharedClient = "@govuk-once/flex-gateway-client";
    const workspace = createRequire(import.meta.url);
    const installed = (specifier: string, from = workspace) =>
      path.dirname(from.resolve(`${specifier}/package.json`));
    const sharedClientDir = installed(sharedClient);

    let domain: string;

    // A domain outside the workspace with the package installed, and its peers beside it, the
    // gateway client as it is published, so nothing resolves through this repository's own
    // packages.
    beforeAll(async () => {
      domain = await mkdtemp(path.join(os.tmpdir(), "codegen-domain-"));
      const modules = path.join(domain, "node_modules");
      await cp(packageDir, path.join(modules, name), { recursive: true });

      const { default: config } = (await import(
        pathToFileURL(path.join(sharedClientDir, "rolldown.config.ts")).href
      )) as { default: RolldownOptions };
      const { output, ...input } = config;
      const build = await rolldown(input);
      try {
        await build.write({
          ...(output as OutputOptions),
          dir: path.join(modules, sharedClient),
        });
      } finally {
        await build.close();
      }

      await mkdir(path.join(modules, "@aws-sdk"), { recursive: true });
      await symlink(
        installed("@aws-sdk/client-lambda", createRequire(sharedClientDir)),
        path.join(modules, "@aws-sdk", "client-lambda"),
      );
      await mkdir(path.join(modules, "@types"), { recursive: true });
      await symlink(
        installed("@types/node"),
        path.join(modules, "@types", "node"),
      );
      await writeFile(
        path.join(domain, "package.json"),
        JSON.stringify({ type: "module" }),
      );
    }, 60_000);

    afterAll(async () => {
      await rm(domain, { recursive: true, force: true });
    });

    it("is versioned from its schemas, and names the gateway client as its one peer", async () => {
      const manifest = JSON.parse(
        await readFile(path.join(packageDir, "package.json"), "utf-8"),
      ) as Record<string, unknown>;
      const { version } = JSON.parse(
        await readFile(path.join(sharedClientDir, "package.json"), "utf-8"),
      ) as { version: string };

      expect(manifest).toMatchObject({
        name,
        type: "module",
        // The mock is the index's to load, never a domain's to import.
        exports: { ".": { types: "./index.d.ts", default: "./index.js" } },
        // The fixture holds two schema versions.
        version: `${version.split(".")[0]}.2.0`,
        peerDependencies: {
          [sharedClient]: `>=${version} <${Number(version.split(".")[0]) + 1}.0.0`,
        },
      });
      expect(manifest).not.toHaveProperty("dependencies");
    });

    // What a package's module or declarations import, a bare import included, sorted.
    const imported = (source: string) =>
      [
        ...source.matchAll(
          /^\s*(?:import|export)\b(?:[^;"]*?\bfrom)?\s*"([^"]+)"/gm,
        ),
      ]
        .map((match) => match[1] ?? "")
        .toSorted();

    it("imports nothing but the gateway client, and its own declarations", () => {
      expect(imported(clientModule)).toEqual([sharedClient]);
      expect(imported(clientDeclarations)).toEqual([
        "./answers.js",
        sharedClient,
      ]);
      expect(clientModule.startsWith("// GENERATED FILE.")).toBe(true);
    });

    // The mock's code is its entry's alone: a domain that imports only the client takes none of
    // it, and the mock reaches its contract through the package's own index.
    it("bundles the mock into its own entry, which imports the gateway client's and Node's own", async () => {
      const read = (file: string) =>
        readFile(path.join(packageDir, file), "utf-8");
      const mockModule = await read("mock.js");

      expect(imported(mockModule)).toEqual([
        `${sharedClient}/mock`,
        "node:async_hooks",
        "node:util",
      ]);
      expect(imported(await read("mock.d.ts"))).toEqual([
        "./answers.js",
        sharedClient,
        name,
      ]);
      expect(mockModule).toContain("mock-request-0001");
      expect(clientModule).not.toContain("mock-request-0001");
    });

    // As the domain SDK bundles a domain's function: one CommonJS file, for Node. The factory's
    // `mock` is in it, but the mock isn't, and the function loads without ever calling it.
    it("leaves the mock out of a domain's function, which loads without it", async () => {
      const { outputFiles = [] } = await esbuild({
        stdin: {
          contents: `
            import { createFixtureClient } from ${JSON.stringify(name)};
            export const gatewayId = createFixtureClient.gatewayId;
            export const mock = typeof createFixtureClient.mock;
          `,
          resolveDir: domain,
          loader: "js",
        },
        absWorkingDir: domain,
        bundle: true,
        write: false,
        format: "cjs",
        platform: "node",
        target: "node26",
        logLevel: "silent",
      });
      const [output] = outputFiles;
      assert(output !== undefined);
      await writeFile(path.join(domain, "function.cjs"), output.text);

      const { stdout } = await execFile(
        process.execPath,
        ["-e", 'console.log(JSON.stringify(require("./function.cjs")))'],
        { cwd: domain, env: {} },
      );

      expect(JSON.parse(stdout)).toEqual({
        gatewayId: "fixture",
        mock: "function",
      });
      expect(output.text).not.toContain("mock-request-0001");
      expect(output.text).not.toContain("createMockGatewayClient");
    }, 60_000);

    it("typechecks a domain against its declarations", async () => {
      const consumer = path.join(domain, "consumer.ts");
      await writeFile(
        consumer,
        `
import { GatewayInvocationError } from "${sharedClient}";
import { withCallerContext } from "${sharedClient}/caller";
import { createFixtureClient, type CreateUserResponse } from "${name}";
// @ts-expect-error the package exports its index alone: a domain reaches the mock through it
import { createMockFixtureClient as exported } from "${name}/mock";

export const unreachable: unknown = exported;
const createMockFixtureClient = await createFixtureClient.mock();
const fixture = createFixtureClient();
// The mock is the client's own type, so a domain is given either.
export const either: typeof fixture = createMockFixtureClient();
// Each function carries its gateway's id, so nothing that is handed one is told it.
export const ids: readonly ["fixture", "fixture"] = [
  createFixtureClient.gatewayId,
  createMockFixtureClient.gatewayId,
];
// The mock's carries what a test may choose: a code, or a name its fixture holds.
type Choosable = (typeof createMockFixtureClient.answers)["createUser"][number];
export const choices: readonly Choosable[] = ["NOT_FOUND", "mock-named"];
// @ts-expect-error the fixture names no such answer
export const unnamed: Choosable = "mock-other";

export async function created(email: string): Promise<string | undefined> {
  const response: CreateUserResponse = await fixture.createUser({
    payload: { email },
  });
  if (!response.ok) return response.meta?.requestId ?? response.error.code;
  return response.data.id;
}

export const handled = (email: string) =>
  withCallerContext({ deadline: Date.now() + 1_000 }, () => created(email));

export const failed = (error: unknown): boolean =>
  error instanceof GatewayInvocationError && error.reason === "aborted";

// @ts-expect-error only the gateway's operations have a function
export const unknown = () => fixture.deleteUser({});
// @ts-expect-error the input is the operation's
export const wrong = () => fixture.createUser({ payload: {} });
// @ts-expect-error the function is named from the gateway's id, never by a domain
export const named = () => createFixtureClient({ functionName: "other" });
`,
      );
      // A domain's settings rather than this repository's, with the packages' declarations and
      // the SDK's checked too.
      const program = ts.createProgram([consumer], {
        strict: true,
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.NodeNext,
        moduleResolution: ts.ModuleResolutionKind.NodeNext,
        noEmit: true,
        skipLibCheck: false,
        types: ["node"],
      });
      const problems = ts
        .getPreEmitDiagnostics(program)
        .map((diagnostic) =>
          ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"),
        );

      expect(problems).toEqual([]);
      // Checking the SDK's declarations takes seconds alone, and over a minute on a CI runner busy
      // with every package's tests.
    }, 120_000);

    it("calls the gateway's function under plain Node", async () => {
      // Lambda's API, answering each invocation in turn.
      const answers = [
        {
          status: 200,
          headers: {},
          body: JSON.stringify({
            ok: true,
            outcome: "created",
            data: { id: "u-1" },
          }),
        },
        {
          status: 200,
          headers: { "x-amz-function-error": "Unhandled" },
          body: "{}",
        },
        // Retryable, were the SDK's retries on.
        {
          status: 429,
          headers: {
            "content-type": "application/json",
            "x-amzn-errortype": "TooManyRequestsException",
          },
          body: JSON.stringify({ message: "Rate exceeded" }),
        },
      ];
      const sent: { url: string | undefined; body: unknown }[] = [];
      const lambda = createServer((request, response) => {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.on("end", () => {
          sent.push({
            url: request.url,
            body: JSON.parse(Buffer.concat(chunks).toString("utf-8")),
          });
          const answer = answers[sent.length - 1];
          response.writeHead(answer?.status ?? 500, answer?.headers);
          response.end(answer?.body);
        });
      });
      await new Promise<void>((resolve) => {
        lambda.listen(0, "127.0.0.1", resolve);
      });
      const address = lambda.address();
      // A string only for a pipe or socket path, and null before it listens.
      assert(typeof address === "object" && address !== null);
      const { port } = address;

      const script = `
        import { GatewayInvocationError } from ${JSON.stringify(sharedClient)};
        import { withCallerContext } from ${JSON.stringify(`${sharedClient}/caller`)};
        import { createFixtureClient } from ${JSON.stringify(name)};

        const fixture = createFixtureClient();
        const input = { payload: { email: "a@b.test" } };
        const reason = (call) => call.then(
          () => "answered",
          (error) => error instanceof GatewayInvocationError ? error.reason : "other",
        );
        // The context the SDK sets, reaching a call made through the gateway's package.
        const secure = { token: "a.caller.token" };
        const called = (context) => withCallerContext(
          { deadline: Date.now() + 60_000, ...context },
          () => fixture.createUser(input),
        );
        const response = await called({ secure });
        const failures = [
          await reason(called({})),
          await reason(called({})),
        ];
        console.log(JSON.stringify({ gatewayId: createFixtureClient.gatewayId, operations: Object.keys(fixture), response, failures }));
      `;
      try {
        // What a domain's function is given, and nothing from this machine's own AWS settings.
        const { stdout } = await execFile(
          process.execPath,
          ["--input-type=module", "-e", script],
          {
            cwd: domain,
            env: {
              AWS_REGION: "eu-west-2",
              AWS_ACCESS_KEY_ID: "AKIDEXAMPLE",
              AWS_SECRET_ACCESS_KEY: "SYNTHETIC",
              AWS_CONFIG_FILE: path.join(domain, "no-config"),
              AWS_SHARED_CREDENTIALS_FILE: path.join(domain, "no-credentials"),
              AWS_ENDPOINT_URL_LAMBDA: `http://127.0.0.1:${String(port)}`,
              FLEX_ENVIRONMENT: "sandbox",
            },
          },
        );

        expect(JSON.parse(stdout)).toEqual({
          gatewayId: "fixture",
          operations: ["createUser"],
          response: { ok: true, outcome: "created", data: { id: "u-1" } },
          failures: ["function_error", "invoke_failed"],
        });
        const url = `/2015-03-31/functions/${encodeURIComponent("gateway-sandbox-fixture:live")}/invocations`;
        const body = {
          operation: "createUser",
          input: { payload: { email: "a@b.test" } },
        };
        // A context without a caller token sends none, and the throttled call was sent once.
        expect(sent).toEqual([
          {
            url,
            body: {
              ...body,
              secure: { token: "a.caller.token" },
            },
          },
          { url, body },
          { url, body },
        ]);
      } finally {
        lambda.close();
      }
    }, 60_000);

    // A domain's unit test: no environment, no AWS, and a token whose signature nothing checks.
    it("answers from the gateway's fixtures under plain Node, as the deployed mock does", async () => {
      const script = `
        import { withCallerContext } from ${JSON.stringify(`${sharedClient}/caller`)};
        import { createFixtureClient } from ${JSON.stringify(name)};

        const createMockFixtureClient = await createFixtureClient.mock();
        const fixture = createMockFixtureClient();
        const called = (token, email) => withCallerContext(
          { deadline: Date.now() + 60_000, secure: { token } },
          () => fixture.createUser({ payload: { email } }),
        );
        const [chosen, other, unchosen] = JSON.parse(process.argv[1]);
        console.log(JSON.stringify([
          createMockFixtureClient.gatewayId,
          createMockFixtureClient.answers,
          await called(chosen, "a@b.test"),
          await called(chosen, "taken@example.test"),
          // JSON leaves out the field, as it would going to the gateway.
          await called(chosen, undefined),
          await called(other, "a@b.test"),
          await called(unchosen, "a@b.test"),
          await called(undefined, "a@b.test"),
        ]));
      `;
      // Signed with a key no gateway knows: the in-process mock checks everything but that.
      const tokens = [
        callerToken({ mockGateways: ["fixture"] }),
        callerToken({ mockGateways: ["fixture"], pairwiseId: "pairwise-b" }),
        callerToken(),
      ];

      const { stdout } = await execFile(
        process.execPath,
        ["--input-type=module", "-e", script, JSON.stringify(tokens)],
        { cwd: domain, env: {} },
      );

      expect(JSON.parse(stdout)).toEqual([
        "fixture",
        { createUser: [...FIXTURE_ERROR_CODES, "mock-named"] },
        {
          ok: true,
          outcome: "created",
          data: { id: "pairwise-id" },
          meta: { requestId: "mock-request-0001" },
        },
        {
          ok: false,
          error: { code: "UPSTREAM_REJECTED" },
          meta: { requestId: "mock-request-0002" },
        },
        { ok: false, error: { code: "INVALID_INPUT" } },
        {
          ok: true,
          outcome: "created",
          data: { id: "pairwise-b" },
          meta: { requestId: "mock-request-0001" },
        },
        { ok: false, error: { code: "UNAUTHENTICATED" } },
        { ok: false, error: { code: "UNAUTHENTICATED" } },
      ]);
    }, 60_000);
  });
});
