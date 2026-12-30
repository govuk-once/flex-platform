import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { FIXTURE_STAGES, synthesizedStage } from "../test/helpers.ts";
import { STAGES } from "./config/stages.ts";
import {
  ACCOUNT_NAME_LENGTH,
  accountNames,
  DEPLOY_WAVES,
  deployWaves,
  waveOutputs,
} from "./deploy-waves.ts";
import { inventory } from "./inventory.ts";

const FRONTDOOR = "100000000002";
const DOMAIN = "100000000003";

describe("deployWaves", () => {
  it("deploys each stack after its dependencies, grouping each wave by account", () => {
    expect(
      deployWaves([
        {
          name: "domain",
          account: DOMAIN,
          dependencies: ["domainaccount", "network"],
        },
        { name: "domainaccount", account: DOMAIN, dependencies: [] },
        {
          name: "frontdoor",
          account: FRONTDOOR,
          dependencies: ["domain", "logs"],
        },
        { name: "logs", account: FRONTDOOR, dependencies: [] },
        { name: "network", account: DOMAIN, dependencies: [] },
      ]),
    ).toEqual([
      [
        { account: FRONTDOOR, stacks: ["logs"] },
        { account: DOMAIN, stacks: ["domainaccount", "network"] },
      ],
      [{ account: DOMAIN, stacks: ["domain"] }],
      [{ account: FRONTDOOR, stacks: ["frontdoor"] }],
    ]);
  });

  it("refuses a stage that needs more waves than the workflow has", () => {
    const chain = Array.from({ length: DEPLOY_WAVES + 1 }, (_, index) => ({
      name: `stack-${String(index)}`,
      account: DOMAIN,
      dependencies: index === 0 ? [] : [`stack-${String(index - 1)}`],
    }));

    expect(() => deployWaves(chain)).toThrow(
      `stack-${String(DEPLOY_WAVES)} deploys in wave ${String(DEPLOY_WAVES + 1)}`,
    );
  });

  it("refuses stacks that depend on each other", () => {
    expect(() =>
      deployWaves([
        { name: "a", account: DOMAIN, dependencies: ["b"] },
        { name: "b", account: DOMAIN, dependencies: ["a"] },
      ]),
    ).toThrow("cycle");
  });

  it("refuses a stack with no account ID", () => {
    expect(() =>
      deployWaves([
        { name: "a", account: "unknown-account", dependencies: [] },
      ]),
    ).toThrow('a is in "unknown-account", which is not an account ID');
  });

  it.each(
    [...FIXTURE_STAGES, ...STAGES].map((stage) => [stage.name, stage] as const),
  )("plans every stack of %s once, after its dependencies", (_, stage) => {
    const stacks = inventory(synthesizedStage(stage));
    const waves = deployWaves(stacks);

    const waveOf = new Map(
      waves.flatMap((wave, index) =>
        wave.flatMap(({ stacks: names }) =>
          names.map((name) => [name, index] as const),
        ),
      ),
    );
    expect([...waveOf.keys()].sort()).toEqual(
      stacks.map((stack) => stack.name).sort(),
    );
    for (const stack of stacks) {
      for (const dependency of stack.dependencies) {
        expect(waveOf.get(dependency)).toBeLessThan(
          waveOf.get(stack.name) ?? -1,
        );
      }
    }
  });

  it.each(
    [...FIXTURE_STAGES, ...STAGES].map((stage) => [stage.name, stage] as const),
  )("names every account of %s, briefly enough to read", (_, stage) => {
    const names = accountNames(stage);

    const accounts = new Set(
      inventory(synthesizedStage(stage)).map((stack) => stack.account),
    );
    expect([...names.keys()].sort()).toEqual([...accounts].sort());
    expect(new Set(names.values()).size).toBe(names.size);
    for (const name of names.values()) {
      expect(name.length).toBeLessThanOrEqual(ACCOUNT_NAME_LENGTH);
    }
  });
});

// GitHub drops a step output that no job output maps, so a wave the workflow lacks would go
// undeployed without a word.
describe("the deploy workflow", () => {
  const workflow = readFileSync(
    new URL("../../../.github/workflows/_deploy.yml", import.meta.url),
    "utf8",
  );
  const waves = Array.from(
    { length: DEPLOY_WAVES },
    (_, index) => `wave${String(index + 1)}`,
  );
  // Each job's text by its ID, which is indented by two spaces under `jobs:`.
  const [, ...parts] = (workflow.split(/^jobs:\n/m)[1] ?? "").split(
    /^ {2}([\w-]+):\n/m,
  );
  const jobs = new Map(
    parts.flatMap((part, index) =>
      index % 2 === 0 ? [[part, parts[index + 1] ?? ""] as const] : [],
    ),
  );

  it("has a job for each wave, and no other but the plan", () => {
    expect([...jobs.keys()]).toEqual(["plan", ...waves]);
  });

  it("passes on each wave the plan writes", () => {
    const outputs = [
      ...(jobs.get("plan") ?? "").matchAll(/^ {6}(wave\w*): (.*)$/gm),
    ].map(([, name, value]) => [name, value]);

    expect(outputs).toEqual(
      waves.map((wave) => [wave, `\${{ steps.waves.outputs.${wave} }}`]),
    );
  });

  it.each(waves)("deploys %s from its own plan, after the last", (wave) => {
    const job = jobs.get(wave) ?? "";
    const previous = waves[waves.indexOf(wave) - 1];
    const read = [...job.matchAll(/\.(wave\d+)\b/g)].map(([, name]) => name);

    // Its condition, its matrix, and its account's name and stacks.
    expect(read).toEqual([wave, wave, wave, wave]);
    expect(/^ {4}needs: (.*)$/m.exec(job)?.[1]).toBe(
      previous === undefined ? "plan" : `[plan, ${previous}]`,
    );
  });
});

describe("accountNames", () => {
  it("names the shared account, and each environment's frontdoor and domain accounts", () => {
    const [, , prod] = FIXTURE_STAGES;

    expect(Object.fromEntries(accountNames(prod))).toMatchObject({
      "300000000001": "shared",
      "300000000002": "frontdoor-dev",
      "300000000003": "dev-main",
      "300000000005": "staging-main",
    });
  });
});

describe("waveOutputs", () => {
  // The deploy workflow reads these lines as job outputs. Each wave's job takes its matrix from
  // one, and the account's name and stacks from the last.
  it("writes each wave's accounts as a GitHub output, then their names and stacks", () => {
    const [dev] = FIXTURE_STAGES;

    expect(waveOutputs(dev, inventory(synthesizedStage(dev)))).toBe(
      [
        `wave1=${JSON.stringify(["100000000001", "100000000002", "100000000003"])}`,
        `wave2=${JSON.stringify(["100000000001", "100000000003"])}`,
        `wave3=${JSON.stringify(["100000000003"])}`,
        `wave4=${JSON.stringify(["100000000002"])}`,
        `deploys=${JSON.stringify({
          wave1: {
            "100000000001": {
              name: "shared",
              stacks: "shared-flow-logs shared-identity shared-release",
            },
            "100000000002": {
              name: "frontdoor-sandbox",
              stacks:
                "frontdoor-sandbox-caller-token-keys frontdoor-sandbox-edge-logs-eu-west-2 frontdoor-sandbox-sealing-keys",
            },
            "100000000003": {
              name: "sandbox-main",
              stacks: "domainaccount-sandbox-main",
            },
          },
          wave2: {
            "100000000001": { name: "shared", stacks: "shared-management" },
            "100000000003": {
              name: "sandbox-main",
              stacks: "network-sandbox-main",
            },
          },
          wave3: {
            "100000000003": {
              name: "sandbox-main",
              stacks:
                "domain-sandbox-domain-a domain-sandbox-domain-b gateway-sandbox-main-udp",
            },
          },
          wave4: {
            "100000000002": {
              name: "frontdoor-sandbox",
              stacks: "frontdoor-sandbox",
            },
          },
        })}`,
        "",
      ].join("\n"),
    );
  });
});
