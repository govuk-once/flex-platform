import { execFile as execFileCb } from "node:child_process";
import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import { heldValue } from "@repo/utils/held-value";
import { isRecord } from "@repo/utils/is-record";
import { afterEach, assert, beforeEach, describe, expect, it } from "vitest";

import {
  CLIENT,
  fixtureWorkspace,
  gateway,
  readJson,
  SDK,
  setFile,
} from "../test/fixture.ts";
import { packPackage, unpackPackage } from "./package.ts";
import { type Chooser, prepare, releaseAll } from "./prepare.ts";
import {
  packRelease,
  publishFinals,
  publishPacked,
  publishRelease,
  type Registry,
} from "./publish.ts";
import { readRecord, RECORD_FILE, type ReleaseRecord } from "./record.ts";
import { verifyRelease } from "./verify.ts";
import type { Bump } from "./versions.ts";
import type { Workspace } from "./workspace.ts";

// A release from end to end, against the fixture workspace: preparing it, packing and publishing
// what goes out at merge, and publishing the finals that go out at production.

let workspace: Workspace;

beforeEach(async () => {
  workspace = await fixtureWorkspace();
});

afterEach(async () => {
  await rm(workspace.root, { recursive: true, force: true });
});

// Answers as given, and remembers what it was asked, and what its answer brings with it.
function chooser(answers: {
  select?: readonly string[];
  bumps?: Record<string, Bump>;
}) {
  const asked = {
    pending: [] as string[],
    next: {} as Record<string, string | undefined>,
    locked: new Map<string, string>(),
    bumped: [] as string[],
  };
  const choose: Chooser = {
    select: (choices, lock) => {
      const pending = choices.filter((c) => c.reason !== undefined);
      asked.pending = pending.map((c) => c.pkg.built.name);
      asked.next = Object.fromEntries(
        pending.map((c) => [c.pkg.built.name, c.next]),
      );
      const answer = new Set(answers.select ?? asked.pending);
      asked.locked = new Map(lock(answer));
      return Promise.resolve(answer);
    },
    bump: (choice) => {
      asked.bumped.push(choice.pkg.built.name);
      return Promise.resolve(answers.bumps?.[choice.pkg.built.name] ?? "patch");
    },
  };
  return { choose, asked };
}

const change = (file: string, text = "export const changed = true;\n") =>
  setFile(workspace.root, file, text);

const readText = (file: string) =>
  readFile(path.join(workspace.root, file), "utf-8");

async function released(): Promise<Record<string, string>> {
  return Object.fromEntries(
    [...(await readRecord(workspace.root))].map(([name, { version }]) => [
      name,
      version,
    ]),
  );
}

const firstRelease = () => prepare(workspace, releaseAll);

describe("prepare", () => {
  it("releases every package at its own version the first time, each after what it depends on", async () => {
    const planned = await firstRelease();

    expect(planned.map((p) => `${p.name}@${p.to}`)).toEqual([
      `${CLIENT}@0.1.0`,
      `${gateway("a")}@0.1.0`,
      `${gateway("b")}@0.1.0`,
      `${SDK}@0.1.0`,
    ]);
    expect(planned[0]).toMatchObject({
      from: undefined,
      reason: "not released yet",
    });
    expect(await released()).toEqual({
      [CLIENT]: "0.1.0",
      [gateway("a")]: "0.1.0",
      [gateway("b")]: "0.1.0",
      [SDK]: "0.1.0",
    });
  });

  it("finds nothing to release when nothing changed since the last release", async () => {
    await firstRelease();
    const record = await readText(RECORD_FILE);

    expect(await prepare(workspace, releaseAll)).toEqual([]);
    expect(await readText(RECORD_FILE)).toBe(record);
  });

  it("releases a changed gateway as a patch, and a new schema as a new minor", async () => {
    await firstRelease();
    await change("gateways/a/src.js");
    await change("gateways/b/schema", "2\n");

    expect(await prepare(workspace, releaseAll)).toEqual([
      {
        name: gateway("a"),
        from: "0.1.0",
        to: "0.1.1",
        reason: "contents changed",
      },
      { name: gateway("b"), from: "0.1.0", to: "0.2.0", reason: "new schema" },
    ]);
  });

  it("releases only what is chosen, when nothing else depends on it or is built into it", async () => {
    await firstRelease();
    await change("gateways/a/src.js");
    await change("gateways/b/src.js");
    const { choose, asked } = chooser({ select: [gateway("b")] });

    const planned = await prepare(workspace, choose);

    expect(asked.pending).toEqual([gateway("a"), gateway("b")]);
    expect(asked.locked.size).toBe(0);
    expect(planned.map((p) => p.name)).toEqual([gateway("b")]);
    expect(await released()).toMatchObject({ [gateway("a")]: "0.1.0" });
  });

  it("raises a declared package's last release by the bump chosen", async () => {
    await firstRelease();
    await change("client/src.js");
    const { choose, asked } = chooser({ bumps: { [CLIENT]: "minor" } });

    const planned = await prepare(workspace, choose);

    expect(asked.next).toEqual({ [CLIENT]: undefined });
    // The SDK depends on the client, so it is released, and asked of, too.
    expect(asked.bumped).toEqual([CLIENT, SDK]);
    expect(planned[0]).toMatchObject({ name: CLIENT, to: "0.2.0" });
    expect(await readJson(workspace.root, "client/package.json")).toMatchObject(
      {
        version: "0.2.0",
      },
    );
  });

  it("locks in everything that depends on a package released", async () => {
    await firstRelease();
    await change("client/src.js");
    const { choose, asked } = chooser({ select: [CLIENT] });

    const planned = await prepare(workspace, choose);

    expect(asked.locked).toEqual(
      new Map([
        [gateway("a"), `depends on ${CLIENT}`],
        [gateway("b"), `depends on ${CLIENT}`],
        [SDK, `depends on ${CLIENT}`],
      ]),
    );
    // Each names the client's new version, which the build after it was set wrote.
    expect(planned).toEqual([
      { name: CLIENT, from: "0.1.0", to: "0.1.1", reason: "contents changed" },
      {
        name: gateway("a"),
        from: "0.1.0",
        to: "0.1.1",
        reason: `depends on ${CLIENT}`,
      },
      {
        name: gateway("b"),
        from: "0.1.0",
        to: "0.1.1",
        reason: `depends on ${CLIENT}`,
      },
      { name: SDK, from: "0.1.0", to: "0.1.1", reason: `depends on ${CLIENT}` },
    ]);
  });

  it("locks in the unreleased changes a package released was built with, and what depends on them", async () => {
    await firstRelease();
    await change("client/src.js");
    await change("gateways/a/src.js");
    const { choose, asked } = chooser({ select: [gateway("a")] });

    await prepare(workspace, choose);

    expect(asked.locked).toEqual(
      new Map([
        [CLIENT, `${gateway("a")} depends on it`],
        [gateway("b"), `depends on ${CLIENT}`],
        [SDK, `depends on ${CLIENT}`],
      ]),
    );
  });

  it("has the gateways follow the client to a major chosen for it", async () => {
    await firstRelease();
    await change("client/src.js");
    const { choose } = chooser({ bumps: { [CLIENT]: "major" } });

    const planned = await prepare(workspace, choose);

    expect(planned.map((p) => `${p.name}@${p.to}`)).toEqual([
      `${CLIENT}@1.0.0`,
      `${gateway("a")}@1.1.0`,
      `${gateway("b")}@1.1.0`,
      `${SDK}@0.1.1`,
    ]);
  });

  it("takes a version a person set by hand without asking, which the gateways follow", async () => {
    await firstRelease();
    await change(
      "client/package.json",
      '{ "name": "@govuk-once/client", "version": "1.0.0" }\n',
    );

    const { choose, asked } = chooser({});

    const planned = await prepare(workspace, choose);

    expect(asked.bumped).toEqual([SDK]);
    expect(planned.map((p) => `${p.name}@${p.to} (${p.reason})`)).toEqual([
      `${CLIENT}@1.0.0 (version set to 1.0.0)`,
      `${gateway("a")}@1.1.0 (new major)`,
      `${gateway("b")}@1.1.0 (new major)`,
      `${SDK}@0.1.1 (contents changed)`,
    ]);
  });

  it("refuses a declared version behind its last release", async () => {
    await firstRelease();
    await change(
      "client/package.json",
      '{ "name": "@govuk-once/client", "version": "0.0.9" }\n',
    );

    await expect(prepare(workspace, releaseAll)).rejects.toThrow(
      "client/package.json holds 0.0.9, behind 0.1.0, its last release.",
    );
  });

  it("writes nothing when nothing is chosen", async () => {
    await firstRelease();
    const record = await readText(RECORD_FILE);
    await change("client/src.js");
    const { choose } = chooser({ select: [] });

    expect(await prepare(workspace, choose)).toEqual([]);
    expect(await readText(RECORD_FILE)).toBe(record);
  });

  it("puts a manifest's version back when the release goes no further", async () => {
    await firstRelease();
    await change("client/src.js");
    // The build after the client's version is set fails.
    let builds = 0;
    const failing: Workspace = {
      ...workspace,
      build: async (root, sources) => {
        if (++builds === 2) throw new Error("build failed");
        await workspace.build(root, sources);
      },
    };

    await expect(prepare(failing, releaseAll)).rejects.toThrow("build failed");
    expect(await readJson(workspace.root, "client/package.json")).toMatchObject(
      {
        version: "0.1.0",
      },
    );
  });
});

// A registry held in memory, which a publish adds to, tarball and all.
function memoryRegistry() {
  const held = new Map<string, Map<string, Buffer>>();
  const sent: string[] = [];
  const registry: Registry = {
    versions: (name) => Promise.resolve([...(held.get(name)?.keys() ?? [])]),
    tarball: (name, version) => {
      const tarball = held.get(name)?.get(version);
      assert(tarball, `${name}@${version} is not published`);
      return Promise.resolve(tarball);
    },
    publish: async (file, tag) => {
      const { name, version } = specOf(path.basename(file));
      const versions = held.get(name) ?? new Map<string, Buffer>();
      assert(!versions.has(version), `${name}@${version} is published twice`);
      held.set(name, versions.set(version, await readFile(file)));
      sent.push(`${name}@${version} ${tag}`);
    },
  };
  return { registry, sent };
}

// The package and version a tarball's name gives, as the fixture's packages are named.
function specOf(file: string): { name: string; version: string } {
  const [, name, version] =
    /^govuk-once-(.+?)-(\d+\.\d+\.\d+(?:-rc\.\d+)?)\.tgz$/.exec(file) ?? [];
  if (name === undefined || version === undefined) {
    throw new Error(`${file} is not a tarball's name.`);
  }
  return { name: `@govuk-once/${name}`, version };
}

const execFile = promisify(execFileCb);
const out = () => path.join(workspace.root, "release-out");

// One file of a tarball, as text.
async function fileIn(tarball: string, file: string): Promise<string> {
  const args = ["-xzOf", tarball, `package/${file}`];
  return (await execFile("tar", args)).stdout;
}

// One file of a published version, as text.
async function publishedFile(
  registry: Registry,
  name: string,
  version: string,
  file: string,
): Promise<string> {
  const tarball = path.join(workspace.root, "published.tgz");
  await writeFile(tarball, await registry.tarball(name, version));
  return fileIn(tarball, file);
}

// Publishes what main holds, under a candidate number, as a run at merge does.
const mergeRun = (registry: Registry, candidate: number) =>
  publishRelease(workspace, candidate, registry);

// The finals, as a run at production publishes them, for a commit main has not moved past
// unless the test says what main's record holds.
async function productionRun(registry: Registry, main?: ReleaseRecord) {
  const deployed = await readRecord(workspace.root);
  return publishFinals({ deployed, main: main ?? deployed }, registry);
}

describe("packRelease", () => {
  const options = () => ({ out: out(), candidate: 7 });
  const manifestIn = async (packed: { file: string } | undefined) => {
    assert(packed, "Nothing was packed there");
    return JSON.parse(
      await fileIn(path.join(out(), packed.file), "package.json"),
    ) as Record<string, unknown>;
  };
  const specs = (
    packed: readonly { name: string; version: string; tag: string }[],
  ) => packed.map((p) => `${p.name}@${p.version} ${p.tag}`);
  const nothing = { packed: [], withheld: [] };

  it("packs nothing before anything is released", async () => {
    const { registry } = memoryRegistry();
    await change("gateways/a/src.js");

    expect(await packRelease(workspace, options(), registry)).toEqual(nothing);
  });

  it("packs a release: the finals published at merge, and a candidate of each gateway", async () => {
    await firstRelease();
    const { registry } = memoryRegistry();

    const plan = await packRelease(workspace, options(), registry);

    expect(specs(plan.packed)).toEqual([
      `${CLIENT}@0.1.0 latest`,
      `${gateway("a")}@0.1.0-rc.7 rc`,
      `${gateway("b")}@0.1.0-rc.7 rc`,
      `${SDK}@0.1.0 latest`,
    ]);
    expect(plan.withheld).toEqual([]);

    // A gateway's candidate names the client's final, published before it.
    expect(await manifestIn(plan.packed[1])).toMatchObject({
      version: "0.1.0-rc.7",
      peerDependencies: { [CLIENT]: ">=0.1.0 <1.0.0" },
      repository: {
        type: "git",
        url: "https://example.com/fixture.git",
        directory: "gateways/a",
      },
    });
    expect(await manifestIn(plan.packed[3])).toMatchObject({
      dependencies: { [CLIENT]: "^0.1.0" },
    });
  });

  it("packs only what the registry is missing, so a later run makes up for one that did not finish", async () => {
    await firstRelease();
    const { registry } = memoryRegistry();
    const plan = await packRelease(workspace, options(), registry);
    // The run stopped after the client and one gateway's candidate.
    for (const packed of plan.packed.slice(0, 2)) {
      await registry.publish(path.join(out(), packed.file), packed.tag);
    }

    expect(
      specs((await packRelease(workspace, options(), registry)).packed),
    ).toEqual([`${gateway("b")}@0.1.0-rc.7 rc`, `${SDK}@0.1.0 latest`]);
  });

  it("packs one candidate of a version, however many runs follow before its final", async () => {
    await firstRelease();
    const { registry, sent } = memoryRegistry();
    await mergeRun(registry, 7);
    sent.length = 0;

    // The candidates are all the gateways have published: neither has a final yet.
    const none = { published: [], skipped: [] };
    expect(await mergeRun(registry, 8)).toEqual(none);
    expect(sent).toEqual([]);

    await productionRun(registry);
    expect(await mergeRun(registry, 9)).toEqual(none);
  });

  it("packs a gateway's later release under the version it records, not the one its build writes", async () => {
    await firstRelease();
    const { registry } = memoryRegistry();
    await mergeRun(registry, 7);
    await productionRun(registry);
    await change("gateways/a/src.js");
    await prepare(workspace, releaseAll);

    const plan = await packRelease(workspace, options(), registry);

    // The build writes the schema's minor at patch 0, and the record holds the patch.
    expect(
      await readJson(workspace.root, "gateways/a/.gen/package/package.json"),
    ).toMatchObject({ version: "0.1.0" });
    expect(await released()).toMatchObject({ [gateway("a")]: "0.1.1" });
    expect(specs(plan.packed)).toEqual([`${gateway("a")}@0.1.1-rc.7 rc`]);
    expect(await manifestIn(plan.packed[0])).toMatchObject({
      version: "0.1.1-rc.7",
    });
  });

  it("packs nothing for changes no release records", async () => {
    await firstRelease();
    const { registry } = memoryRegistry();
    await mergeRun(registry, 7);
    await productionRun(registry);
    await change("gateways/a/src.js");
    await change("client/src.js");

    expect(await packRelease(workspace, options(), registry)).toEqual(nothing);
  });

  it("passes over a release main has changed since, and holds back what names it", async () => {
    await firstRelease();
    await change("client/src.js");
    const { registry } = memoryRegistry();

    const plan = await packRelease(workspace, options(), registry);

    expect(plan.packed).toEqual([]);
    expect(plan.withheld).toEqual([
      {
        name: CLIENT,
        version: "0.1.0",
        reason:
          "main has changed it since its release, so a later release replaces it",
      },
      ...[gateway("a"), gateway("b"), SDK].map((name) => ({
        name,
        version: "0.1.0",
        reason: `its build names ${CLIENT} 0.1.0, which is not published`,
      })),
    ]);
  });

  it("refuses a record that releases a package nothing builds", async () => {
    await firstRelease();
    await rm(path.join(workspace.root, "gateways/b/package.json"));
    const { registry } = memoryRegistry();

    await expect(packRelease(workspace, options(), registry)).rejects.toThrow(
      `${RECORD_FILE} releases ${gateway("b")}, which nothing here builds.`,
    );
  });
});

describe("publishRelease", () => {
  it("publishes a release in order, each package under its tag", async () => {
    await firstRelease();
    const { registry, sent } = memoryRegistry();

    expect(await publishRelease(workspace, 1, registry)).toEqual({
      published: [
        `${CLIENT}@0.1.0`,
        `${gateway("a")}@0.1.0-rc.1`,
        `${gateway("b")}@0.1.0-rc.1`,
        `${SDK}@0.1.0`,
      ],
      skipped: [],
    });
    expect(sent).toEqual([
      `${CLIENT}@0.1.0 latest`,
      `${gateway("a")}@0.1.0-rc.1 rc`,
      `${gateway("b")}@0.1.0-rc.1 rc`,
      `${SDK}@0.1.0 latest`,
    ]);
  });

  it("lists what it holds back with the reason, and publishes the rest", async () => {
    await firstRelease();
    const { registry } = memoryRegistry();
    await publishRelease(workspace, 1, registry);
    await productionRun(registry);
    await change("gateways/a/src.js");
    await change("gateways/b/src.js");
    await prepare(workspace, releaseAll);
    // main has changed one gateway again since that release.
    await change("gateways/b/src.js", "export const b = 3;\n");

    expect(await publishRelease(workspace, 2, registry)).toEqual({
      published: [`${gateway("a")}@0.1.1-rc.2`],
      skipped: [
        {
          spec: `${gateway("b")}@0.1.1`,
          reason:
            "main has changed it since its release, so a later release replaces it",
        },
      ],
    });
  });
});

describe("publishPacked", () => {
  it("passes over a version that is already published", async () => {
    await firstRelease();
    const { registry, sent } = memoryRegistry();
    const options = { out: out(), candidate: 1 };
    const { packed } = await packRelease(workspace, options, registry);
    await registry.publish(
      path.join(out(), "govuk-once-client-0.1.0.tgz"),
      "latest",
    );
    sent.length = 0;

    expect(await publishPacked(out(), packed, registry)).toEqual({
      published: [
        `${gateway("a")}@0.1.0-rc.1`,
        `${gateway("b")}@0.1.0-rc.1`,
        `${SDK}@0.1.0`,
      ],
      skipped: [{ spec: `${CLIENT}@0.1.0`, reason: "it is already published" }],
    });
    expect(sent).toHaveLength(3);
  });
});

describe("publishFinals", () => {
  it("publishes each gateway's final as its candidate's files, under the recorded version", async () => {
    await firstRelease();
    const { registry, sent } = memoryRegistry();
    await mergeRun(registry, 7);
    sent.length = 0;

    expect(await productionRun(registry)).toEqual({
      published: [`${gateway("a")}@0.1.0`, `${gateway("b")}@0.1.0`],
      skipped: [],
    });
    expect(sent).toEqual([
      `${gateway("a")}@0.1.0 latest`,
      `${gateway("b")}@0.1.0 latest`,
    ]);

    const file = (version: string, name: string) =>
      publishedFile(registry, gateway("a"), version, name);
    const manifest = async (version: string) =>
      JSON.parse(await file(version, "package.json")) as Record<
        string,
        unknown
      >;
    expect(await manifest("0.1.0")).toEqual({
      ...(await manifest("0.1.0-rc.7")),
      version: "0.1.0",
    });
    expect(await file("0.1.0", "index.js")).toBe(
      await file("0.1.0-rc.7", "index.js"),
    );

    // Running it again publishes nothing more.
    expect(await productionRun(registry)).toEqual({
      published: [],
      skipped: [],
    });
  });

  it("publishes the candidate's files whatever main builds by then", async () => {
    await firstRelease();
    const { registry } = memoryRegistry();
    await mergeRun(registry, 7);
    const candidate = await publishedFile(
      registry,
      gateway("a"),
      "0.1.0-rc.7",
      "index.js",
    );
    // The commit platform-prod deployed holds the release, and changes since.
    await change("gateways/a/src.js");

    expect(await productionRun(registry)).toMatchObject({
      published: [`${gateway("a")}@0.1.0`, `${gateway("b")}@0.1.0`],
    });
    expect(
      await publishedFile(registry, gateway("a"), "0.1.0", "index.js"),
    ).toBe(candidate);
  });

  it("publishes a final only while main's record still holds its version", async () => {
    await firstRelease();
    const { registry, sent } = memoryRegistry();
    await mergeRun(registry, 7);
    sent.length = 0;
    // Since the commit platform-prod deployed, main has released one gateway again, and no
    // longer records the other.
    const main = new Map(await readRecord(workspace.root));
    main.set(gateway("a"), {
      ...heldValue(main, gateway("a")),
      version: "0.1.1",
    });
    main.delete(gateway("b"));

    expect(await productionRun(registry, main)).toEqual({
      published: [],
      skipped: [
        {
          spec: `${gateway("a")}@0.1.0`,
          reason: "main's record now holds 0.1.1",
        },
        {
          spec: `${gateway("b")}@0.1.0`,
          reason: "main's record does not hold it",
        },
      ],
    });
    expect(sent).toEqual([]);
  });

  it("publishes no final before a candidate of it is published", async () => {
    await firstRelease();
    const { registry, sent } = memoryRegistry();
    const plan = await packRelease(
      workspace,
      { out: out(), candidate: 7 },
      registry,
    );
    // The run at merge stopped after the client and one gateway's candidate.
    for (const packed of plan.packed.slice(0, 2)) {
      await registry.publish(path.join(out(), packed.file), packed.tag);
    }
    sent.length = 0;

    expect(await productionRun(registry)).toEqual({
      published: [`${gateway("a")}@0.1.0`],
      skipped: [gateway("b"), SDK].map((name) => ({
        spec: `${name}@0.1.0`,
        reason: "no candidate of it is published",
      })),
    });
    expect(sent).toEqual([`${gateway("a")}@0.1.0 latest`]);
  });

  // A candidate of gateway a's first release, packed by hand under any number: of the release's
  // files, or of others when given other code.
  const candidateOfA = async (number: number, code?: string) => {
    const options = { out: out(), candidate: number };
    await packRelease(workspace, options, memoryRegistry().registry);
    const file = path.join(
      out(),
      `govuk-once-gateway-a-0.1.0-rc.${number}.tgz`,
    );
    if (code !== undefined) {
      const dir = path.join(workspace.root, "other-files");
      await unpackPackage(await readFile(file), dir);
      const manifest = await readJson(dir, "package.json");
      assert(isRecord(manifest), "The candidate has no manifest");
      await writeFile(path.join(dir, "index.js"), code);
      await packPackage(dir, manifest, file);
    }
    return file;
  };

  it("takes the oldest candidate of a version that has more than one", async () => {
    await firstRelease();
    const { registry } = memoryRegistry();
    await registry.publish(await candidateOfA(10), "rc");
    await registry.publish(await candidateOfA(7), "rc");
    const fetched: string[] = [];
    const watched: Registry = {
      ...registry,
      tarball: (name, version) => {
        fetched.push(version);
        return registry.tarball(name, version);
      },
    };

    expect(await productionRun(watched)).toMatchObject({
      published: [`${gateway("a")}@0.1.0`],
    });
    // By the candidates' numbers, not the order of their names.
    expect(fetched).toEqual(["0.1.0-rc.7"]);
  });

  it("fails for a candidate whose files are not the release's, publishing nothing from it", async () => {
    await firstRelease();
    const { registry, sent } = memoryRegistry();
    await registry.publish(
      await candidateOfA(5, "export const a = 2;\n"),
      "rc",
    );
    await registry.publish(await candidateOfA(7), "rc");
    sent.length = 0;

    await expect(productionRun(registry)).rejects.toThrow(
      `${gateway("a")}@0.1.0-rc.5 does not hold what ${RECORD_FILE} released as 0.1.0, so no final is published from it.`,
    );
    expect(sent).toEqual([]);
  });
});

describe("verifyRelease", () => {
  it("names what a release records, when each builds as recorded", async () => {
    await firstRelease();

    expect(await verifyRelease(workspace, new Map())).toEqual([
      CLIENT,
      gateway("a"),
      gateway("b"),
      SDK,
    ]);
  });

  it("releases nothing when the record is unchanged", async () => {
    await firstRelease();
    const before = await readRecord(workspace.root);
    await change("gateways/a/src.js");

    expect(await verifyRelease(workspace, before)).toEqual([]);
  });

  it("refuses a release that does not build as it records", async () => {
    await firstRelease();
    await change("gateways/a/src.js");
    await change("gateways/b/schema", "2\n");

    await expect(verifyRelease(workspace, new Map())).rejects.toThrow(
      [
        `${gateway("a")} does not build as ${RECORD_FILE} releases it, at 0.1.0. Prepare the release again.`,
        `${gateway("b")} does not build as ${RECORD_FILE} releases it, at 0.1.0. Prepare the release again.`,
      ].join("\n"),
    );
  });

  it("refuses a release of a package nothing builds", async () => {
    await firstRelease();
    await rm(path.join(workspace.root, "gateways/b/package.json"));

    await expect(verifyRelease(workspace, new Map())).rejects.toThrow(
      `${RECORD_FILE} releases ${gateway("b")}, which nothing here builds.`,
    );
  });
});
