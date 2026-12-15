import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import { runPlan } from "../src/plan-run.js";
import {
  type Answer,
  API,
  JOB_TOKEN,
  json,
  network,
  REQUEST_TOKEN,
  TOKEN_REQUEST_URL,
} from "./network.ts";
import { tokenWith } from "./token.ts";

const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const VERSION = "1.4.2";
const BUNDLE = Buffer.from("a bundle");
const SHA256 = createHash("sha256").update(BUNDLE).digest("hex");
const PLANS = `${API}/environments/development/domains/example/plans`;

// A token as a job in no GitHub environment has one: it names none.
const TOKEN = tokenWith({ exp: 3600 });
const TOKEN_ISSUED = () => json(200, { value: TOKEN });

const PLANNED = (outcome: string, liveVersion?: string) =>
  json(200, {
    environment: "development",
    domain: "example",
    version: VERSION,
    sha256: SHA256,
    outcome,
    ...(liveVersion !== undefined && { liveVersion }),
  });

// What `flex build` leaves in the workspace.
const FILES = {
  "/work/dist/bundle.zip": BUNDLE,
  "/work/dist/version": `${VERSION}\n`,
};

// A job as the runner starts the action in one, with `plan/action.yml`'s defaults filled in.
function job(
  answers: readonly Answer[],
  {
    env = {},
    files = FILES,
  }: {
    env?: Record<string, string | undefined>;
    files?: Record<string, string | Buffer>;
  } = {},
) {
  const { fetch, sent } = network(answers);
  const printed: string[] = [];
  const written: Record<string, string> = {};
  return {
    sent,
    printed,
    written,
    io: {
      env: {
        GITHUB_ACTION_REF: COMMIT,
        GITHUB_WORKSPACE: "/work",
        GITHUB_OUTPUT: "/runner/output",
        GITHUB_STEP_SUMMARY: "/runner/summary",
        ACTIONS_ID_TOKEN_REQUEST_URL: TOKEN_REQUEST_URL,
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: REQUEST_TOKEN,
        INPUT_DOMAIN: "example",
        INPUT_ENVIRONMENT: "development",
        INPUT_API: API,
        INPUT_BUNDLE: "dist/bundle.zip",
        ...env,
      },
      readFile: (file: string) => {
        const held = Object.hasOwn(files, file) ? files[file] : undefined;
        if (held === undefined) throw new Error(`ENOENT: SYNTHETIC ${file}`);
        return Buffer.from(held);
      },
      appendFile: (file: string, text: string) => {
        written[file] = (written[file] ?? "") + text;
      },
      print: (line: string) => {
        printed.push(line);
      },
      fetch,
      now: () => 0,
    },
  };
}

describe("runPlan", () => {
  it("asks about the bundle as the version beside it, in the environment the workflow names, and sends nothing else", async () => {
    const { io, sent, printed, written } = job([
      TOKEN_ISSUED(),
      PLANNED("release", "1.4.1"),
    ]);

    expect(await runPlan(io)).toBe(0);

    expect(sent.map(({ method, url }) => `${method} ${url}`)).toEqual([
      expect.stringContaining(TOKEN_REQUEST_URL),
      `POST ${PLANS}`,
    ]);
    expect(JSON.parse(sent[1]?.body ?? "")).toEqual({
      version: VERSION,
      sha256: SHA256,
    });
    const said = `example ${VERSION} would be released to development, over 1.4.1`;
    expect(printed.filter((line) => !line.startsWith("::"))).toEqual([said]);
    expect(written["/runner/output"]).toBe(
      [
        "outcome=release",
        `version=${VERSION}`,
        `sha256=${SHA256}`,
        "live-version=1.4.1",
        "",
      ].join("\n"),
    );
    expect(written["/runner/summary"]).toBe(`${said}\n`);
  });

  it("asks about the environment the workflow names, whatever the job's token names", async () => {
    const { io, sent } = job(
      [json(200, { value: JOB_TOKEN }), PLANNED("live")],
      {
        env: { INPUT_ENVIRONMENT: "staging" },
      },
    );

    expect(await runPlan(io)).toBe(0);
    expect(sent[1]?.url).toBe(
      `${API}/environments/staging/domains/example/plans`,
    );
  });

  // Every outcome is an answer, so none fails the step: the workflow decides what each means.
  it.each([
    ["release", undefined, "would be released to development"],
    ["live", VERSION, "is already live in development"],
    [
      "held",
      "1.4.1",
      `would not be released to development: ${VERSION} is already another bundle. Raising the version releases it`,
    ],
    [
      "superseded",
      "1.5.0",
      "would not be released to development: 1.5.0 is live",
    ],
    [
      "superseded",
      undefined,
      "would not be released to development: a later version is live",
    ],
  ])(
    "succeeds for the outcome %s where %s is live, and says what it means",
    async (outcome, liveVersion, sentence) => {
      const { io, printed, written } = job([
        TOKEN_ISSUED(),
        PLANNED(outcome, liveVersion),
      ]);

      expect(await runPlan(io)).toBe(0);
      expect(printed.filter((line) => !line.startsWith("::"))).toEqual([
        `example ${VERSION} ${sentence}`,
      ]);
      expect(written["/runner/output"]).toContain(`outcome=${outcome}\n`);
      expect(written["/runner/summary"]).toBe(
        `example ${VERSION} ${sentence}\n`,
      );
    },
  );

  it("sets no live version where the platform records none", async () => {
    const { io, written } = job([TOKEN_ISSUED(), PLANNED("release")]);

    expect(await runPlan(io)).toBe(0);
    expect(written["/runner/output"]).not.toContain("live-version");
  });

  it("fails when the API refuses to answer, with its reason", async () => {
    const { io, printed, written } = job([
      TOKEN_ISSUED(),
      json(403, { message: "Forbidden" }),
    ]);

    expect(await runPlan(io)).toBe(1);
    expect(printed.filter((line) => line.startsWith("::error::"))).toEqual([
      "::error::The pipeline API answered 403: Forbidden",
    ]);
    expect(written).toEqual({});
  });

  it("fails when the API can't be reached", async () => {
    const { io, printed } = job([TOKEN_ISSUED(), new TypeError("SYNTHETIC")]);

    expect(await runPlan(io)).toBe(1);
    expect(printed.filter((line) => line.startsWith("::error::"))).toEqual([
      "::error::The pipeline API could not be reached",
    ]);
  });

  it("names the token to the runner as a secret, and prints it nowhere else", async () => {
    const { io, printed, written } = job([
      TOKEN_ISSUED(),
      PLANNED("release", "1.4.1"),
    ]);

    expect(await runPlan(io)).toBe(0);

    expect(printed.filter((line) => line.startsWith("::add-mask::"))).toEqual([
      `::add-mask::${TOKEN}`,
    ]);
    const rest = [
      ...printed.filter((line) => !line.startsWith("::add-mask::")),
      ...Object.values(written),
    ].join("\n");
    expect(rest).not.toContain(TOKEN);
    expect(rest).not.toContain("SYNTHETIC");
  });

  it("runs only from a commit, never a branch or a tag", async () => {
    for (const ref of ["main", "v1", COMMIT.slice(0, 7), "", undefined]) {
      const { io, sent, printed } = job([], {
        env: { GITHUB_ACTION_REF: ref },
      });

      expect(await runPlan(io)).toBe(1);
      expect(printed).toEqual([
        "::error::Pin this action to a commit, as `uses: govuk-once/flex-platform/domains/release-action/plan@<the commit's full SHA>`. It doesn't run from a branch or a tag",
      ]);
      expect(sent).toEqual([]);
    }
  });

  it.each([
    [
      { INPUT_ENVIRONMENT: "" },
      "::error::`environment` must be the platform's environment to ask about, such as `development`",
    ],
    [
      { INPUT_DOMAIN: "" },
      "::error::`domain` must be the domain's name in the platform's config, such as `example`",
    ],
    [
      { ACTIONS_ID_TOKEN_REQUEST_URL: undefined },
      "::error::The job can't ask GitHub for its token. Give the job the permission `id-token: write`",
    ],
  ])("fails before it asks for anything, given %j", async (env, message) => {
    const { io, sent, printed } = job([], { env });

    expect(await runPlan(io)).toBe(1);
    expect(printed).toEqual([message]);
    expect(sent).toEqual([]);
  });

  it("fails before it asks for anything when the workspace has no bundle or no version", async () => {
    const missing = [
      [
        { "/work/dist/version": FILES["/work/dist/version"] },
        "::error::The workspace has no bundle at the path `bundle` names. Build it before this step, with `flex build`",
      ],
      [
        { "/work/dist/bundle.zip": BUNDLE },
        "::error::The bundle has no `version` file beside it. Build both before this step, with `flex build`",
      ],
    ] as const;
    for (const [files, message] of missing) {
      const { io, sent, printed } = job([], { files });

      expect(await runPlan(io)).toBe(1);
      expect(printed).toEqual([message]);
      expect(sent).toEqual([]);
    }
  });
});
