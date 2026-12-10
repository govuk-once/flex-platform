import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import { run } from "../src/run.js";
import {
  type Answer,
  API,
  JOB_TOKEN,
  json,
  network,
  REQUEST_TOKEN,
  TOKEN_ISSUED,
  TOKEN_REQUEST_URL,
} from "./network.ts";
import { tokenWith } from "./token.ts";

const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const VERSION = "1.4.2";
const BUNDLE = Buffer.from("a bundle");
const SHA256 = createHash("sha256").update(BUNDLE).digest("hex");
const RELEASE_ID = "0193a1b2-c3d4-7e5f-8a6b-0123456789ab";
const UPLOAD_URL =
  "https://bucket.s3.eu-west-2.amazonaws.com/example/bundle/hash.zip?X-Amz-Signature=SYNTHETIC";
const DOMAIN_URL = `${API}/environments/development/domains/example`;

const UPLOAD_SIGNED = () =>
  json(200, {
    uploaded: false,
    method: "PUT",
    url: UPLOAD_URL,
    headers: { "if-none-match": "*" },
  });
const QUEUED = () =>
  json(202, { releaseId: RELEASE_ID, version: VERSION, sha256: SHA256 });
const STATE = (status: string, more = {}) =>
  json(200, { releaseId: RELEASE_ID, status, ...more });

// A release from start to finish: the job's token, the upload, the release and one time of
// asking how it went.
const released = (state: Response): Answer[] => [
  TOKEN_ISSUED(),
  UPLOAD_SIGNED(),
  new Response(null, { status: 200 }),
  QUEUED(),
  state,
];

// What `flex build` leaves in the workspace.
const FILES = {
  "/work/dist/bundle.zip": BUNDLE,
  "/work/dist/version": `${VERSION}\n`,
};

// A job as the runner starts the action in one, with `action.yml`'s defaults filled in.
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
        INPUT_API: API,
        INPUT_BUNDLE: "dist/bundle.zip",
        "INPUT_WAIT-MINUTES": "17",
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
      sleep: () => Promise.resolve(),
    },
  };
}

describe("run", () => {
  it("uploads the bundle as the version beside it, releases it and waits for it to be live", async () => {
    const { io, sent, printed, written } = job(
      released(STATE("released", { functionVersion: "3", moved: true })),
    );

    expect(await run(io)).toBe(0);

    expect(sent.map(({ method, url }) => `${method} ${url}`)).toEqual([
      expect.stringContaining(TOKEN_REQUEST_URL),
      `POST ${DOMAIN_URL}/uploads`,
      `PUT ${UPLOAD_URL}`,
      `POST ${DOMAIN_URL}/releases`,
      `GET ${DOMAIN_URL}/releases/${RELEASE_ID}`,
    ]);
    expect(JSON.parse(sent[1]?.body ?? "")).toEqual({
      version: VERSION,
      sha256: SHA256,
      size: BUNDLE.length,
    });
    expect(sent[2]?.body).toBe(BUNDLE.toString());
    expect(printed.filter((line) => !line.startsWith("::"))).toEqual([
      `Uploaded ${VERSION} as example/bundle/${SHA256}.zip`,
      `Asked the platform to release ${VERSION} to development: release ${RELEASE_ID}`,
      `example ${VERSION} is live in development, function version 3`,
    ]);
    expect(written["/runner/output"]).toBe(
      [
        `version=${VERSION}`,
        `sha256=${SHA256}`,
        `release-id=${RELEASE_ID}`,
        "function-version=3",
        "moved=true",
        "",
      ].join("\n"),
    );
    expect(written["/runner/summary"]).toBe(
      [
        `### example ${VERSION} is live in development, function version 3`,
        "",
        "| | |",
        "|---|---|",
        `| Bundle | \`${SHA256}\` |`,
        `| Release | \`${RELEASE_ID}\` |`,
        "",
        "",
      ].join("\n"),
    );
  });

  it("releases to the environment the job's token names", async () => {
    const { io, sent } = job([
      json(200, { value: tokenWith({ environment: "staging", exp: 3600 }) }),
      json(200, { version: VERSION, sha256: SHA256, uploaded: true }),
      QUEUED(),
      STATE("released", { moved: true }),
    ]);

    expect(await run(io)).toBe(0);
    expect(sent[1]?.url).toBe(
      `${API}/environments/staging/domains/example/uploads`,
    );
  });

  it("reads the version from beside the bundle, wherever the workflow says the bundle is", async () => {
    const { io, sent } = job(released(STATE("released", { moved: true })), {
      env: { INPUT_BUNDLE: "out/code.zip" },
      files: {
        ...FILES,
        "/work/dist/version": "9.9.9\n",
        "/work/out/code.zip": BUNDLE,
        "/work/out/version": `${VERSION}\n`,
      },
    });

    expect(await run(io)).toBe(0);
    expect(JSON.parse(sent[1]?.body ?? "")).toMatchObject({ version: VERSION });
  });

  it("says there was nothing to do for a version that was already live", async () => {
    const { io, printed, written } = job([
      TOKEN_ISSUED(),
      json(200, { version: VERSION, sha256: SHA256, uploaded: true }),
      QUEUED(),
      STATE("released", { functionVersion: "3", moved: false }),
    ]);

    expect(await run(io)).toBe(0);
    expect(printed.filter((line) => !line.startsWith("::"))).toEqual([
      `The platform already holds ${VERSION}, as example/bundle/${SHA256}.zip. Nothing to upload.`,
      `Asked the platform to release ${VERSION} to development: release ${RELEASE_ID}`,
      `example ${VERSION} is already live in development, function version 3. Nothing to do.`,
    ]);
    expect(written["/runner/output"]).toContain("moved=false\n");
  });

  it("asks GitHub for another token when the release outlasts the first", async () => {
    let time = 0;
    // Good for 70 seconds, so for the first 10: it isn't used in its last minute.
    const first = tokenWith({ environment: "development", exp: 70 });
    const { io, sent, printed } = job([
      json(200, { value: first }),
      UPLOAD_SIGNED(),
      new Response(null, { status: 200 }),
      QUEUED(),
      STATE("queued"),
      STATE("releasing"),
      TOKEN_ISSUED(),
      STATE("released", { functionVersion: "3", moved: true }),
    ]);

    const exit = await run({
      ...io,
      now: () => time,
      sleep: (ms) => {
        time += ms;
        return Promise.resolve();
      },
    });

    expect(exit).toBe(0);
    expect(sent.map(({ method, url }) => `${method} ${url}`)).toEqual([
      expect.stringContaining(TOKEN_REQUEST_URL),
      `POST ${DOMAIN_URL}/uploads`,
      `PUT ${UPLOAD_URL}`,
      `POST ${DOMAIN_URL}/releases`,
      `GET ${DOMAIN_URL}/releases/${RELEASE_ID}`,
      `GET ${DOMAIN_URL}/releases/${RELEASE_ID}`,
      expect.stringContaining(TOKEN_REQUEST_URL),
      `GET ${DOMAIN_URL}/releases/${RELEASE_ID}`,
    ]);
    expect(printed.filter((line) => line.startsWith("::"))).toEqual([
      `::add-mask::${first}`,
      `::add-mask::${JOB_TOKEN}`,
    ]);
  });

  it("names the token to the runner as a secret, and prints it nowhere else", async () => {
    const { io, printed, written } = job(
      released(STATE("released", { moved: true })),
    );

    expect(await run(io)).toBe(0);

    const masks = printed.filter((line) => line.startsWith("::add-mask::"));
    expect(masks).toEqual([`::add-mask::${JOB_TOKEN}`]);
    const rest = [
      ...printed.filter((line) => !line.startsWith("::add-mask::")),
      ...Object.values(written),
    ].join("\n");
    expect(rest).not.toContain(JOB_TOKEN);
    expect(rest).not.toContain("SYNTHETIC");
  });

  it("runs only from a commit, never a branch or a tag", async () => {
    for (const ref of [
      "main",
      "v1",
      "v1.2.3",
      COMMIT.slice(0, 7),
      "",
      undefined,
    ]) {
      const { io, sent, printed } = job([], {
        env: { GITHUB_ACTION_REF: ref },
      });

      expect(await run(io)).toBe(1);
      expect(printed).toEqual([
        "::error::Pin this action to a commit, as `uses: govuk-once/flex-platform/domains/release-action@<the commit's full SHA>`. It doesn't run from a branch or a tag",
      ]);
      expect(sent).toEqual([]);
    }
  });

  it("fails before it asks for anything when an input is wrong", async () => {
    const { io, sent, printed } = job([], { env: { INPUT_DOMAIN: "" } });

    expect(await run(io)).toBe(1);
    expect(printed).toEqual([
      "::error::`domain` must be the domain's name in the platform's config, such as `example`",
    ]);
    expect(sent).toEqual([]);
  });

  it("fails before it asks for anything when the workspace has no bundle or no version", async () => {
    const missing = [
      [
        { "/work/dist/version": FILES["/work/dist/version"] },
        "::error::The workspace has no bundle at the path `bundle` names. Build it before this step, with `flex build`",
      ],
      [
        // A package.json is no place the version is read from.
        {
          "/work/dist/bundle.zip": BUNDLE,
          "/work/package.json": '{ "version": "1.4.2" }',
        },
        "::error::The bundle has no `version` file beside it. Build both before this step, with `flex build`",
      ],
      [
        { ...FILES, "/work/dist/version": "1.4.2-rc.1\n" },
        "::error::The version beside the bundle must be MAJOR.MINOR.PATCH, such as 1.4.2, and nothing more. `flex build` writes it",
      ],
    ] as const;
    for (const [files, message] of missing) {
      const { io, sent, printed } = job([], { files });

      expect(await run(io)).toBe(1);
      expect(printed).toEqual([message]);
      expect(sent).toEqual([]);
    }
  });

  it("says which permission a job that can't ask for its token lacks", async () => {
    for (const name of [
      "ACTIONS_ID_TOKEN_REQUEST_URL",
      "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
    ]) {
      const { io, sent, printed } = job([], { env: { [name]: undefined } });

      expect(await run(io)).toBe(1);
      expect(printed).toEqual([
        "::error::The job can't ask GitHub for its token. Give the job the permission `id-token: write`",
      ]);
      expect(sent).toEqual([]);
    }
  });

  it("fails for a job in no GitHub environment, and asks the API nothing", async () => {
    const { io, sent, printed } = job([
      json(200, { value: tokenWith({ repository_id: "1" }) }),
    ]);

    expect(await run(io)).toBe(1);
    expect(printed.at(-1)).toMatch(
      /^::error::The job runs in no GitHub environment\. /,
    );
    expect(sent).toHaveLength(1);
  });

  it("fails for a release the platform refused, and still says which release it was", async () => {
    const { io, printed, written } = job(
      released(STATE("refused", { step: "check-order", reason: "superseded" })),
    );

    expect(await run(io)).toBe(1);
    expect(printed.at(-1)).toBe(
      "::error::The platform refused the release (step check-order, reason superseded): a later version, or a release asked for later, is live",
    );
    expect(written["/runner/output"]).toBe(
      [
        `version=${VERSION}`,
        `sha256=${SHA256}`,
        `release-id=${RELEASE_ID}`,
        "",
      ].join("\n"),
    );
    expect(written["/runner/summary"]).toBeUndefined();
  });

  it("stops waiting after the minutes the workflow gives", async () => {
    let time = 0;
    const { io, printed } = job(
      [
        ...released(STATE("releasing")),
        ...new Array(12).fill(0).map(() => STATE("releasing")),
      ],
      { env: { "INPUT_WAIT-MINUTES": "1" } },
    );

    const exit = await run({
      ...io,
      now: () => time,
      sleep: (ms) => {
        time += ms;
        return Promise.resolve();
      },
    });

    expect(exit).toBe(1);
    // Said once, however often the answer was the same.
    expect(
      printed.filter((line) => line === "The platform is releasing it"),
    ).toHaveLength(1);
    expect(printed.at(-1)).toBe(
      "::error::The release isn't live after 1 minutes: it is still releasing. It may yet finish",
    );
  });

  // The runner reads each line a step prints for commands.
  it("never lets a value it prints start a line of its own", async () => {
    const { io, printed } = job([
      json(200, { value: "SYNTHETIC%\r\n::stop-commands::a" }),
    ]);

    expect(await run(io)).toBe(1);
    expect(printed).toEqual([
      "::add-mask::SYNTHETIC%25%0D%0A::stop-commands::a",
      "::error::GitHub's token could not be read",
    ]);
  });

  it("writes no output or summary where the runner names no file for one", async () => {
    const { io, written } = job(released(STATE("released", { moved: true })), {
      env: { GITHUB_OUTPUT: undefined, GITHUB_STEP_SUMMARY: undefined },
    });

    expect(await run(io)).toBe(0);
    expect(written).toEqual({});
  });
});
