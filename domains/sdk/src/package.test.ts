import { execFile as execFileCb } from "node:child_process";
import {
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import { validate } from "@scalar/openapi-parser";
import { rolldown } from "rolldown";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import manifest from "../package.json" with { type: "json" };
import config from "../rolldown.config.ts";
import { bundleFunction } from "./build/bundle.ts";

const execFile = promisify(execFileCb);

const ROOT = path.join(import.meta.dirname, "..");

const FIXTURES = path.join(ROOT, "test", "fixtures");

// Where the compiler is shown the built declarations: inside this package, so their imports of the
// peers resolve to its own copies, as a domain's resolve to the domain's.
const PUBLISHED_DIR = path.join(ROOT, "published");
const PUBLISHED = path.join(PUBLISHED_DIR, "index.d.ts");
const PUBLISHED_TESTING = path.join(PUBLISHED_DIR, "testing.d.ts");

// A domain's own settings, as strict as the workspace's.
const COMPILER_OPTIONS: ts.CompilerOptions = {
  strict: true,
  exactOptionalPropertyTypes: true,
  noUncheckedIndexedAccess: true,
  module: ts.ModuleKind.NodeNext,
  moduleResolution: ts.ModuleResolutionKind.NodeNext,
  target: ts.ScriptTarget.ES2024,
  allowImportingTsExtensions: true,
  noEmit: true,
  types: [],
};

interface Problem {
  readonly file: string;
  readonly message: string;
}

// Compiled beside the fixture domain: two mistakes the published types must still refuse, and a
// test of the domain through the harness.
const WRONG_HANDLER = "wrong-handler.ts";
const OWN_ENTRY = "own-entry.ts";
const DOMAIN_TEST = "domain-test.ts";

const MODULES: Readonly<Record<string, string>> = {
  [OWN_ENTRY]: `
import { createLambdaHandler } from "@govuk-once/flex-domain-sdk";

import domain from "./domain.ts";

export const handler = createLambdaHandler(domain);
`,
  [WRONG_HANDLER]: `
import { defineDomain } from "@govuk-once/flex-domain-sdk";

import { getTodo } from "./routes/get-todo.ts";
import { TodoSchema } from "./schemas.ts";

export const mistake = defineDomain({
  name: "domain-a",
  routes: {
    "POST /v1/todos": { handler: getTodo, responses: { 201: TodoSchema } },
  },
});
`,
  [DOMAIN_TEST]: `
import { createTestClient } from "@govuk-once/flex-domain-sdk/testing";

import domain from "./domain.ts";
import { createStoreClient } from "./store.ts";

// A stand-in for a gateway's mock, which a client package's \`./mock\` exports.
const createMockStoreClient = Object.assign(() => createStoreClient(), {
  gatewayId: createStoreClient.gatewayId,
  answers: { getTodo: ["NOT_FOUND", "mock-empty"] },
} as const);

const client = createTestClient(domain, {
  gateways: { store: createMockStoreClient },
  callers: ["bob"],
});

export const response = client.then((created) =>
  created
    .as("bob")
    .answering({ store: { getTodo: "mock-empty" } })
    .get("/v1/todos"),
);

export const unanswerable = client.then((created) =>
  // @ts-expect-error the mock has no such answer
  created.answering({ store: { getTodo: "mock-other" } }),
);

// @ts-expect-error every gateway the domain declares needs its mock
export const unmocked = createTestClient(domain);
`,
};

// What a module or declarations file imports, a bare import included.
const imported = (source: string) =>
  [
    ...source.matchAll(
      /^\s*(?:import|export)\b(?:[^;"]*?\bfrom)?\s*"([^"]+)"/gm,
    ),
  ].map((match) => match[1] ?? "");

describe("the published package", () => {
  let dist: string;

  const read = (name: string) => readFile(path.join(dist, name), "utf-8");

  // The compiler's problems with the fixture domain and the mistakes beside it. One program is
  // compiled for every test, since building one is most of their time.
  let problems: readonly Problem[];

  beforeAll(async () => {
    // Under this package's node_modules, so the command and the function's module find their
    // dependencies, as they do installed beside the SDK, and nothing else sees the build.
    dist = await mkdtemp(path.join(ROOT, "node_modules", ".published-"));

    const { output, ...input } = config;

    const build = await rolldown(input);

    try {
      await build.write({ ...(output as object), dir: dist });
    } finally {
      await build.close();
    }

    problems = await compile(MODULES);
  }, 60_000);

  afterAll(async () => {
    await rm(dist, { recursive: true, force: true });
  });

  // The built declarations a module names: the package's entries by name, and the declarations'
  // own chunks, which are only in memory.
  function published(
    specifier: string,
    containingFile: string,
  ): string | undefined {
    if (specifier === manifest.name) return PUBLISHED;
    if (specifier === `${manifest.name}/testing`) return PUBLISHED_TESTING;
    if (
      path.dirname(containingFile) === PUBLISHED_DIR &&
      specifier.startsWith("./")
    ) {
      return path.join(PUBLISHED_DIR, specifier.replace(/\.js$/, ".d.ts"));
    }
    return undefined;
  }

  // The built declarations, and the modules given, by where the compiler is shown them.
  async function virtualFiles(
    extra: Readonly<Record<string, string>>,
  ): Promise<Map<string, string>> {
    const declarations = (await readdir(dist)).filter((name) =>
      name.endsWith(".d.ts"),
    );

    return new Map<string, string>([
      ...(await Promise.all(
        declarations.map(async (name): Promise<[string, string]> => [
          path.join(PUBLISHED_DIR, name),
          await read(name),
        ]),
      )),
      ...Object.entries(extra).map(([name, source]): [string, string] => [
        path.join(FIXTURES, name),
        source,
      ]),
    ]);
  }

  // Resolves the package's name to the built declarations, and any other module as Node would.
  function resolveLiterals(
    host: ts.ModuleResolutionHost,
  ): NonNullable<ts.CompilerHost["resolveModuleNameLiterals"]> {
    return (
      literals,
      containingFile,
      redirected,
      options,
      containingSourceFile,
    ) =>
      literals.map((literal) => {
        const builtFile = published(literal.text, containingFile);

        return builtFile !== undefined
          ? {
              resolvedModule: {
                resolvedFileName: builtFile,
                extension: ts.Extension.Dts,
                isExternalLibraryImport: true,
              },
            }
          : ts.resolveModuleName(
              literal.text,
              containingFile,
              options,
              host,
              undefined,
              redirected,
              ts.getModeForUsageLocation(
                containingSourceFile,
                literal,
                options,
              ),
            );
      });
  }

  // Compiles the fixture domain, or the roots given, and any modules given beside it, with the
  // package's name resolved to the built declarations. Returns the compiler's problems, and fails
  // if anything in src/ was read, so the declarations alone are what typed the domain.
  async function compile(
    extra: Readonly<Record<string, string>>,
    roots: readonly string[] = [path.join(FIXTURES, "domain.ts")],
  ): Promise<Problem[]> {
    const virtual = await virtualFiles(extra);

    const host = ts.createCompilerHost(COMPILER_OPTIONS);

    const fileExists = host.fileExists.bind(host);

    const getSourceFile = host.getSourceFile.bind(host);

    host.fileExists = (file) => virtual.has(file) || fileExists(file);

    host.getSourceFile = (file, languageVersion, ...rest) => {
      const source = virtual.get(file);

      return source === undefined
        ? getSourceFile(file, languageVersion, ...rest)
        : ts.createSourceFile(file, source, languageVersion);
    };

    host.resolveModuleNameLiterals = resolveLiterals(host);

    const program = ts.createProgram({
      rootNames: [...roots, ...virtual.keys()],
      options: COMPILER_OPTIONS,
      host,
    });

    const fromSource = program
      .getSourceFiles()
      .map(({ fileName }) => fileName)
      .filter((fileName) => fileName.startsWith(path.join(ROOT, "src")));

    expect(fromSource).toEqual([]);

    return ts.getPreEmitDiagnostics(program).map(({ file, messageText }) => ({
      file: path.basename(file?.fileName ?? ""),
      message: ts.flattenDiagnosticMessageText(messageText, "\n"),
    }));
  }

  it("imports only its own files, its dependencies, its peers and Node's own modules", async () => {
    const packages = [
      ...Object.keys(manifest.dependencies),
      ...Object.keys(manifest.peerDependencies),
    ];

    const files = await readdir(dist);

    for (const file of files.filter((name) => name.endsWith(".js"))) {
      for (const name of imported(await read(file))) {
        const allowed =
          name.startsWith("node:") ||
          (name.startsWith("./") && files.includes(name.slice(2))) ||
          packages.some((pkg) => name === pkg || name.startsWith(`${pkg}/`));

        expect(allowed, `${file} imports ${name}`).toBe(true);
      }
    }
  });

  it("types a domain with its declarations alone", () => {
    const refused = [WRONG_HANDLER, OWN_ENTRY];

    expect(problems.filter(({ file }) => file === DOMAIN_TEST)).toEqual([]);

    expect(problems.filter(({ file }) => !refused.includes(file))).toEqual([]);
  });

  // The command writes the function's entry point, so a domain has none to write.
  it("offers a domain no way to make the function's handler itself", () => {
    expect(problems.filter(({ file }) => file === OWN_ENTRY)).toEqual([
      {
        file: OWN_ENTRY,
        message: expect.stringContaining(
          "has no exported member 'createLambdaHandler'",
        ) as string,
      },
    ]);
  });

  it("still refuses a handler typed for another route", () => {
    expect(problems.filter(({ file }) => file === WRONG_HANDLER)).toEqual([
      {
        file: WRONG_HANDLER,
        message: expect.stringContaining(
          `Type 'Handler<"GET /v1/todos/{id}">' is not assignable`,
        ) as string,
      },
    ]);
  });

  // A domain of its own, since a program registers one: a call route beside a handler that returns
  // a gateway's error, and a call to an operation its gateway does not have.
  it("types a domain that mixes call routes and handlers with its declarations alone", async () => {
    const mixed = {
      "mixed-domain.ts": `
import { defineDomain } from "@govuk-once/flex-domain-sdk";
import { z } from "zod";

import { countNotices } from "./mixed-handler.ts";
import { noticesGateway } from "./notices.ts";

const domain = defineDomain({
  name: "domain-b",
  gateways: { notices: noticesGateway(() => undefined) },
  routes: {
    "GET /v1/notices/{noticeId}": {
      call: "notices.getNotice",
      params: z.object({ noticeId: z.string() }),
      responses: { 200: z.object({ id: z.string() }), 404: null },
    },
    "GET /v1/count": {
      handler: countNotices,
      responses: { 200: z.object({ count: z.number() }) },
    },
  },
});

export default domain;

declare module "@govuk-once/flex-domain-sdk" {
  interface Register {
    readonly domain: typeof domain;
  }
}
`,
      "mixed-handler.ts": `
import type { Handler } from "@govuk-once/flex-domain-sdk";

export const countNotices: Handler<"GET /v1/count"> = async ({ gateways }) => {
  const notices = await gateways.notices.listNotices();
  if (!notices.ok) return notices;
  return { status: 200, body: { count: notices.data.length } };
};
`,
      "mixed-mistake.ts": `
import { defineDomain } from "@govuk-once/flex-domain-sdk";

import { noticesGateway } from "./notices.ts";

export const mistake = defineDomain({
  name: "domain-b",
  gateways: { notices: noticesGateway(() => undefined) },
  routes: {
    "GET /v1/notices": { call: "notices.listNotises", responses: { 204: null } },
  },
});
`,
    };

    const found = await compile(mixed, []);

    expect(found).toEqual([
      {
        file: "mixed-mistake.ts",
        message: expect.stringContaining(
          'operation \\"listNotises\\" not found',
        ) as string,
      },
    ]);
  }, 60_000);

  // What an editor offers where \`|\` stands in a module beside the fixtures, seeing the package
  // through its built declarations as compile does.
  async function suggestions(source: string): Promise<string[]> {
    const file = path.join(FIXTURES, "suggesting.ts");

    const virtual = await virtualFiles({
      "suggesting.ts": source.replace("|", ""),
    });

    const fileExists = (name: string) =>
      virtual.has(name) || ts.sys.fileExists(name);

    const readSource = (name: string) =>
      virtual.get(name) ?? ts.sys.readFile(name);

    const service = ts.createLanguageService({
      getScriptFileNames: () => [file],
      getScriptVersion: () => "1",
      getScriptSnapshot: (name) => {
        const text = readSource(name);

        return text === undefined
          ? undefined
          : ts.ScriptSnapshot.fromString(text);
      },
      getCurrentDirectory: () => ROOT,
      getCompilationSettings: () => COMPILER_OPTIONS,
      getDefaultLibFileName: (options) => ts.getDefaultLibFilePath(options),
      fileExists,
      readFile: readSource,
      resolveModuleNameLiterals: resolveLiterals({
        fileExists,
        readFile: readSource,
      }),
    });

    const offered = service.getCompletionsAtPosition(
      file,
      source.indexOf("|"),
      { triggerCharacter: '"' },
    );

    return offered?.entries.map(({ name }) => name) ?? [];
  }

  // The editor completes a call from the gateways the domain declares, wherever they are written.
  const GATEWAYS = "gateways: { notices: noticesGateway(() => undefined) },";

  it.each([
    [
      "before its routes, with a call begun",
      `${GATEWAYS}
  routes: { "GET /v1/notices": { call: "notices.get|", responses: { 204: null } } },`,
    ],
    [
      "after its routes, with a call not begun",
      `routes: { "GET /v1/notices": { call: "|", responses: { 204: null } } },
  ${GATEWAYS}`,
    ],
  ])(
    "offers a call route its gateways' operations, declared %s",
    async (_case, fields) => {
      const source = `
import { defineDomain } from "@govuk-once/flex-domain-sdk";

import { noticesGateway } from "./notices.ts";

export const suggested = defineDomain({
  name: "domain-c",
  ${fields}
});
`;

      expect(await suggestions(source)).toEqual([
        "notices.listNotices",
        "notices.getNotice",
        "notices.searchNotices",
        "notices.createNotice",
        "notices.updateNotice",
        "notices.deleteNotice",
      ]);
    },
    60_000,
  );

  async function domainRepository(): Promise<string> {
    const repo = await mkdtemp(`${dist}-repo-`);

    const installed = path.join(repo, "node_modules", "@govuk-once");

    // Without a manifest of its own, the domain's imports of the SDK resolve through this
    // package's, to its sources.
    await writeFile(
      path.join(repo, "package.json"),
      JSON.stringify({
        name: "domain-a",
        version: "1.4.2",
        private: true,
        type: "module",
      }),
    );

    await cp(FIXTURES, path.join(repo, "src"), { recursive: true });

    await mkdir(installed, { recursive: true });

    await symlink(dist, path.join(installed, "flex-domain-sdk"), "dir");

    return repo;
  }

  it("builds a domain with its command, as a domain's repository runs it", async () => {
    const repo = await domainRepository();

    try {
      const { stdout } = await execFile(
        process.execPath,
        [path.join(dist, "flex.js"), "build", "src/domain.ts"],
        { cwd: repo },
      );

      expect(stdout).toMatch(
        /^dist\/bundle\.zip: \d+ bytes, SHA-256 [\da-f]{64}\ndist\/openapi\.json: \d+ bytes\ndist\/version: 1\.4\.2\n$/,
      );

      expect(await readdir(path.join(repo, "dist"))).toEqual([
        "bundle.zip",
        "openapi.json",
        "version",
      ]);

      const document = await readFile(
        path.join(repo, "dist", "openapi.json"),
        "utf-8",
      );

      expect((await validate(document)).errors).toEqual([]);
      expect(JSON.parse(document)).toMatchObject({
        info: { title: "domain-a", version: "1.4.2" },
      });
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  it("bundles one copy of what the index and the function share, naming no directory", async () => {
    const repo = await domainRepository();

    try {
      const { code } = await bundleFunction(
        path.join(repo, "src", "domain.ts"),
        { handlerPath: path.join(dist, "lambda.js"), workingDir: repo },
      );

      // Each module's comment names it relative to the repository's real path.
      const root = await realpath(repo);

      const modules = [...code.matchAll(/^\/\/ (\S+)$/gm)].map(([, name]) =>
        path.resolve(root, name ?? ""),
      );

      expect(
        modules.filter((name) => name.endsWith("/check-domain.js")),
      ).toHaveLength(1);
      expect(
        modules.filter((name) => name.startsWith(path.join(ROOT, "src"))),
      ).toEqual([]);
      expect(code).not.toContain(repo);
      // The harness is the testing entry's alone, and never reaches a domain's function. Its
      // test token's push ID stands for it.
      expect(code).not.toContain("-push-id");
      expect(await read("testing.js")).toContain("-push-id");
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  it("starts its command with the line that runs it with Node", async () => {
    expect(await read("flex.js")).toMatch(/^#!\/usr\/bin\/env node\n/);
  });

  it("has a manifest of its own, with its entry and its command", async () => {
    const published = JSON.parse(await read("package.json")) as Record<
      string,
      unknown
    >;

    expect(published).toEqual({
      name: "@govuk-once/flex-domain-sdk",
      version: manifest.version,
      description: manifest.description,
      type: "module",
      exports: {
        ".": { types: "./index.d.ts", default: "./index.js" },
        "./testing": { types: "./testing.d.ts", default: "./testing.js" },
      },
      bin: { flex: "./flex.js" },
      files: [
        "app.js",
        "check-domain.js",
        "flex.js",
        "index.d.ts",
        "index.js",
        "is-record.js",
        "lambda.js",
        "openapi.js",
        "responses.js",
        "testing.d.ts",
        "testing.js",
        "types.d.ts",
      ],
      sideEffects: false,
      dependencies: manifest.dependencies,
      peerDependencies: manifest.peerDependencies,
    });
  });
});
