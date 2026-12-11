import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { heldValue } from "@repo/utils/held-value";
import { isRecord } from "@repo/utils/is-record";

import { execFile } from "./exec-file.ts";
import { publishedManifest } from "./manifest.ts";
import {
  contentDigest,
  packPackage,
  tarballName,
  unpackPackage,
} from "./package.ts";
import {
  readRecord,
  RECORD_FILE,
  type Release,
  type ReleaseRecord,
} from "./record.ts";
import { buildsAsRecorded, statusesOf } from "./status.ts";
import { candidatesOf, candidateVersion } from "./versions.ts";
import {
  buildWorkspace,
  declaredVersions,
  dependenciesOf,
  dependencyOrder,
  nameOf,
  type Publishable,
  readManifest,
  repositoryOf,
  SCOPE,
  type Workspace,
} from "./workspace.ts";

// What the pipeline runs. Nothing is published that a release did not record.
//
// At merge, on main, `publishRelease` packs each recorded version the registry does not have yet,
// and publishes it: the finals of what is released as it merges, such as the client, and a
// candidate of each gateway's package, which stands in for its final until platform-prod has
// deployed the release.
//
// At production, on the commit platform-prod deployed, `publishFinals` publishes each gateway
// package's final. It builds nothing: the final is its candidate's own files, under the version
// the release recorded, so what is published is what was tried, whatever main builds by then.
//
// Each run publishes whatever is missing, so a run that was dropped or failed is made up by the
// next, and running one again changes nothing.

export interface Packed {
  readonly name: string;
  readonly version: string;
  /** The tarball, from the directory it was packed into. */
  readonly file: string;
  /** A candidate goes out under `rc`, never `latest`, since a publish moves `latest` to it. */
  readonly tag: "rc" | "latest";
}

/** A recorded version not packed, and why. */
export interface Withheld {
  readonly name: string;
  readonly version: string;
  readonly reason: string;
}

export interface Plan {
  readonly packed: readonly Packed[];
  readonly withheld: readonly Withheld[];
}

export interface PackOptions {
  /** The directory the tarballs are written to. It is emptied first. */
  readonly out: string;
  /** The number the candidates are packed under. */
  readonly candidate: number;
}

export async function packRelease(
  workspace: Workspace,
  options: PackOptions,
  registry: Registry,
): Promise<Plan> {
  const { root } = workspace;
  const record = await readRecord(root);
  const pkgs = dependencyOrder(await buildWorkspace(workspace));
  const statuses = await statusesOf(workspace, pkgs, record);
  for (const name of record.keys()) {
    if (!statuses.has(name)) {
      throw new Error(
        `${RECORD_FILE} releases ${name}, which nothing here builds.`,
      );
    }
  }
  // What the registry holds of each package a release recorded, or that a build can name.
  const finalOnly = new Set(
    pkgs.filter((pkg) => pkg.source.finalAt === "merge").map(nameOf),
  );
  const published = new Map(
    await Promise.all(
      [...new Set([...record.keys(), ...finalOnly])].map(
        async (name): Promise<[string, Set<string>]> => [
          name,
          new Set(await registry.versions(name)),
        ],
      ),
    ),
  );

  const declared = await declaredVersions(workspace);
  const repository = await repositoryOf(root);
  await rm(options.out, { recursive: true, force: true });
  await mkdir(options.out, { recursive: true });
  const plan = { packed: [] as Packed[], withheld: [] as Withheld[] };
  const pack = async (
    tag: Packed["tag"],
    pkg: Publishable,
    version: string,
  ) => {
    const file = tarballName(nameOf(pkg), version);
    const manifest = publishedManifest(pkg.built, {
      version,
      workspace: declared,
      repository,
      directory: pkg.directory,
    });
    await packPackage(pkg.builtDir, manifest, path.join(options.out, file));
    plan.packed.push({ name: nameOf(pkg), version, file, tag });
  };
  // A package names each package whose final goes out at merge at the version its build does.
  // That version must be published, or published first by this run. Before that package's first
  // release, once its version is set ahead of a release, or once its release is passed over, it is
  // neither, and what names it waits for its next release.
  const unpublished = (pkg: Publishable) =>
    dependenciesOf(pkg, finalOnly)
      .map((dep) => heldValue(statuses, dep).pkg.built)
      .find(
        (dep) =>
          !heldValue(published, dep.name).has(dep.version) &&
          !plan.packed.some(
            (p) => p.name === dep.name && p.version === dep.version,
          ),
      );

  // Why a recorded version is not packed, or nothing when it is.
  const withheld = (pkg: Publishable): string | undefined => {
    // A release is checked as it merges, so main building it differently means later changes
    // replaced it. It is passed over, and the next release takes the next version.
    if (!buildsAsRecorded(heldValue(statuses, nameOf(pkg)))) {
      return "main has changed it since its release, so a later release replaces it";
    }
    const dep = unpublished(pkg);
    return dep === undefined
      ? undefined
      : `its build names ${dep.name} ${dep.version}, which is not published`;
  };

  for (const pkg of pkgs) {
    const name = nameOf(pkg);
    const release = record.get(name);
    if (release === undefined) continue;
    const { version } = release;
    const versions = heldValue(published, name);
    if (versions.has(version)) continue;
    // A package whose final waits for production has one candidate of each version. Its final
    // is that candidate's files, so once the candidate is out nothing more is packed.
    const candidate = pkg.source.finalAt === "production";
    if (candidate && candidatesOf(version, [...versions]).length > 0) continue;
    const reason = withheld(pkg);
    if (reason !== undefined) {
      plan.withheld.push({ name, version, reason });
    } else if (candidate) {
      await pack("rc", pkg, candidateVersion(version, options.candidate));
    } else {
      await pack("latest", pkg, version);
    }
  }
  return plan;
}

export interface Registry {
  /** Every version of the package published, or none when the package is not there. */
  versions(name: string): Promise<string[]>;
  /** A published version's tarball. */
  tarball(name: string, version: string): Promise<Buffer>;
  publish(file: string, tag: string): Promise<void>;
}

// What a registry says of a package, in the document it serves at the package's name: each
// version published, and where its tarball is.
export function tarballsFrom(
  document: unknown,
  name: string,
): Map<string, string> {
  const versions = isRecord(document) ? document.versions : undefined;
  if (!isRecord(versions)) {
    throw new Error(`The registry gave no versions for ${name}.`);
  }
  return new Map(
    Object.entries(versions).map(([version, manifest]): [string, string] => {
      const dist = isRecord(manifest) ? manifest.dist : undefined;
      const tarball = isRecord(dist) ? dist.tarball : undefined;
      if (typeof tarball !== "string") {
        throw new TypeError(
          `The registry gave no tarball for ${name}@${version}.`,
        );
      }
      return [version, tarball];
    }),
  );
}

// The registry, read over HTTP with the token and published to through pnpm, from the workspace
// root. A package's versions are read from the registry's own document, never with `pnpm view`.
// That resolves a tag first, `latest` unless told another, and a package with only candidates has
// no `latest`: pnpm then answers that the package is not there, and a candidate would be packed
// again on every run.
export function httpRegistry(
  url: string,
  token: string | undefined,
  root: string,
): Registry {
  const base = new URL(url.endsWith("/") ? url : `${url}/`);
  // The token goes to the registry and nowhere else, whatever address the registry names.
  const get = async (target: URL): Promise<Response> => {
    if (target.origin !== base.origin) {
      throw new Error(
        `${target.origin} is not the registry, ${base.origin}, so nothing is read from it.`,
      );
    }
    if (token === undefined || token === "") {
      throw new Error(
        "Reading the registry needs a token, in NODE_AUTH_TOKEN.",
      );
    }
    return fetch(target, {
      headers: { accept: "application/json", authorization: `Bearer ${token}` },
    });
  };
  const tarballs = async (name: string): Promise<Map<string, string>> => {
    const response = await get(new URL(name.replace("/", "%2F"), base));
    if (response.status === 404) return new Map();
    if (!response.ok) {
      throw new Error(
        `The registry gave no answer for ${name}: ${response.status}.`,
      );
    }
    return tarballsFrom(await response.json(), name);
  };
  return {
    async versions(name) {
      return [...(await tarballs(name)).keys()];
    },
    async tarball(name, version) {
      const address = (await tarballs(name)).get(version);
      if (address === undefined) {
        throw new Error(`The registry does not hold ${name}@${version}.`);
      }
      const response = await get(new URL(address));
      if (!response.ok) {
        throw new Error(
          `The registry gave no tarball for ${name}@${version}: ${response.status}.`,
        );
      }
      return Buffer.from(await response.arrayBuffer());
    },
    async publish(file, tag) {
      const args = ["publish", file, "--tag", tag, "--no-git-checks"];
      await execFile("pnpm", args, { cwd: root });
    },
  };
}

// The registry the workspace's .npmrc names for the scope, with the token the pipeline gives the
// step, which is the one .npmrc has pnpm publish with.
export async function workspaceRegistry(root: string): Promise<Registry> {
  const key = `${SCOPE.slice(0, -1)}:registry`;
  const { stdout } = await execFile("pnpm", ["config", "get", key], {
    cwd: root,
  });
  const url = stdout.trim();
  if (!URL.canParse(url)) {
    throw new Error(`The workspace's .npmrc names no registry for ${SCOPE}.`);
  }
  return httpRegistry(url, process.env.NODE_AUTH_TOKEN, root);
}

/** A version not published, and why. */
export interface Skipped {
  readonly spec: string;
  readonly reason: string;
}

/** What a run published, and what it did not. */
export interface Published {
  readonly published: string[];
  readonly skipped: Skipped[];
}

// Each package goes out under the tag it was packed for, in the order it was packed, so a
// dependency is published before what names it. A version already published is passed over, so
// a run that failed part of the way through can run again.
export async function publishPacked(
  dir: string,
  packed: readonly Packed[],
  registry: Registry,
): Promise<Published> {
  const published: string[] = [];
  const skipped: Skipped[] = [];
  for (const entry of packed) {
    const spec = `${entry.name}@${entry.version}`;
    if ((await registry.versions(entry.name)).includes(entry.version)) {
      skipped.push({ spec, reason: "it is already published" });
      continue;
    }
    await registry.publish(path.join(dir, entry.file), entry.tag);
    published.push(spec);
  }
  return { published, skipped };
}

// Packs what the registry is missing, under the candidate number given, and publishes it. The
// tarballs are kept no longer than the run. A recorded version that is held back is listed with
// what was skipped.
export async function publishRelease(
  workspace: Workspace,
  candidate: number,
  registry: Registry,
): Promise<Published> {
  const out = await mkdtemp(path.join(tmpdir(), "release-publish-"));
  try {
    const plan = await packRelease(workspace, { out, candidate }, registry);
    const { published, skipped } = await publishPacked(
      out,
      plan.packed,
      registry,
    );
    const withheld = plan.withheld.map(({ name, version, reason }) => ({
      spec: `${name}@${version}`,
      reason,
    }));
    return { published, skipped: [...withheld, ...skipped] };
  } finally {
    await rm(out, { recursive: true, force: true });
  }
}

export interface FinalsOf {
  /** The record as the commit platform-prod deployed holds it. */
  readonly deployed: ReleaseRecord;
  /** The record as main holds it when the finals are published. */
  readonly main: ReleaseRecord;
}

// Publishes the final of each recorded version that has a candidate and no final yet: a gateway's
// package, once platform-prod has deployed its release. A package whose final goes out at merge
// never has a candidate.
//
// The final is the candidate's files, packed again under the recorded version. Nothing is built,
// so it does not matter what main builds by now. A version has one candidate, and the oldest is
// taken of any more. Its files must have the digest the record holds, which is what makes it the
// release, or publishing stops there.
//
// A final goes out only while main's record still holds its version. Once a later release
// replaces it, that release's final is the one to publish, and publishing this one after it would
// move `latest` back.
export async function publishFinals(
  { deployed, main }: FinalsOf,
  registry: Registry,
): Promise<Published> {
  const published: string[] = [];
  const skipped: Skipped[] = [];
  const work = await mkdtemp(path.join(tmpdir(), "release-finals-"));
  try {
    for (const [name, release] of deployed) {
      const spec = `${name}@${release.version}`;
      const versions = await registry.versions(name);
      if (versions.includes(release.version)) continue;
      const [oldest] = candidatesOf(release.version, versions);
      if (oldest === undefined) {
        skipped.push({ spec, reason: "no candidate of it is published" });
        continue;
      }
      const current = main.get(name)?.version;
      if (current !== release.version) {
        const reason =
          current === undefined
            ? "main's record does not hold it"
            : `main's record now holds ${current}`;
        skipped.push({ spec, reason });
        continue;
      }
      const file = await finalFrom(name, release, oldest, registry, work);
      await registry.publish(file, "latest");
      published.push(spec);
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
  return { published, skipped };
}

// The final's tarball, packed in `work` from the candidate's files. A candidate whose files do not
// have the release's digest is not the release: the registry holds something no release recorded,
// or something changed it since. That is never passed over.
async function finalFrom(
  name: string,
  { version, digest }: Release,
  candidate: string,
  registry: Registry,
  work: string,
): Promise<string> {
  const dir = path.join(work, tarballName(name, candidate));
  await unpackPackage(await registry.tarball(name, candidate), dir);
  const manifest = await readManifest(path.join(dir, "package.json"));
  if ((await contentDigest(dir, manifest)) !== digest) {
    throw new Error(
      `${name}@${candidate} does not hold what ${RECORD_FILE} released as ${version}, so no final is published from it.`,
    );
  }
  const file = path.join(work, tarballName(name, version));
  await packPackage(dir, { ...manifest, version }, file);
  return file;
}
