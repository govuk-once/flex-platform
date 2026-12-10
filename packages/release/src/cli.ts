import { existsSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

import { execFile } from "./exec-file.ts";
import { type Planned, prepare, releaseAll } from "./prepare.ts";
import { terminalChooser } from "./prompt.ts";
import {
  type Published,
  publishFinals,
  publishRelease,
  workspaceRegistry,
} from "./publish.ts";
import {
  candidateNumber,
  readRecord,
  RECORD_FILE,
  recordAt,
  recordOnMain,
} from "./record.ts";
import { SOURCES } from "./sources.ts";
import { verifyRelease } from "./verify.ts";
import { buildSources, type Workspace } from "./workspace.ts";

const workspaceAt = (root: string): Workspace => ({
  root,
  sources: SOURCES,
  build: buildSources,
});

// The command, run from the workspace root:
//
//   release [--all]                 prepare a release, by a person
//   release verify --base <commit>  on a pull request, against its base
//   release publish                 in the pipeline, on main
//   release finals                  in the pipeline, on the commit platform-prod deployed
//
// A command takes what it needs as named options, never by position.
//
// Exported and free of process handling, so it is exercised as a function; the bin script is the
// exit code and nothing else.

export function pullRequestBody(planned: readonly Planned[]): string {
  const rows = planned.map(
    ({ name, from, to, reason }) =>
      `| \`${name}\` | ${from ?? "none"} | ${to} | ${reason} |`,
  );
  return ["| Package | From | To | Why |", "|---|---|---|---|", ...rows].join(
    "\n",
  );
}

async function prepareCommand(root: string, args: string[]): Promise<string> {
  const { values } = parseArgs({
    args,
    options: { all: { type: "boolean", default: false } },
  });
  const { stdout } = await execFile("git", ["status", "--porcelain"], {
    cwd: root,
  });
  if (stdout.trim() !== "") {
    throw new Error(
      "The working tree has changes. A release records what is committed, so commit or stash them first.",
    );
  }
  const planned = await prepare(
    workspaceAt(root),
    values.all ? releaseAll : terminalChooser,
  );
  if (planned.length === 0) return "Nothing to release.";
  return [
    `Wrote ${RECORD_FILE}. Commit it with any manifest the release changed, and open a pull request:`,
    "",
    pullRequestBody(planned),
  ].join("\n");
}

async function verifyCommand(root: string, args: string[]): Promise<string> {
  const { values } = parseArgs({
    args,
    options: { base: { type: "string" } },
  });
  if (values.base === undefined) {
    throw new Error("release verify needs --base <commit>.");
  }
  const released = await verifyRelease(
    workspaceAt(root),
    await recordAt(root, values.base),
  );
  return released.length === 0
    ? "Releases nothing."
    : released.map((name) => `releases ${name}, as recorded`).join("\n");
}

function publishedLines({ published, skipped }: Published): string {
  const lines = [
    ...published.map((spec) => `published ${spec}`),
    ...skipped.map(({ spec, reason }) => `skipped ${spec}, as ${reason}`),
  ];
  return lines.length === 0 ? "Nothing to publish." : lines.join("\n");
}

async function publishCommand(root: string, args: string[]): Promise<string> {
  parseArgs({ args });
  return publishedLines(
    await publishRelease(
      workspaceAt(root),
      await candidateNumber(root),
      await workspaceRegistry(root),
    ),
  );
}

async function finalsCommand(root: string, args: string[]): Promise<string> {
  parseArgs({ args });
  return publishedLines(
    await publishFinals(
      { deployed: await readRecord(root), main: await recordOnMain(root) },
      await workspaceRegistry(root),
    ),
  );
}

export async function main(
  root: string,
  argv: readonly string[],
): Promise<string> {
  if (!existsSync(path.join(root, "pnpm-workspace.yaml"))) {
    throw new Error("Run release from the workspace root.");
  }
  const [command, ...rest] = argv;
  if (command === "verify") return verifyCommand(root, rest);
  if (command === "publish") return publishCommand(root, rest);
  if (command === "finals") return finalsCommand(root, rest);
  return prepareCommand(root, [...argv]);
}
