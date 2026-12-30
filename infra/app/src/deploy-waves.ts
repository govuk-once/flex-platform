import { heldValue } from "@repo/utils/held-value";
import { sortedEntries } from "@repo/utils/sorted-entries";

import type { StageConfig } from "./config/types.ts";
import type { StackInventory } from "./inventory.ts";

/**
 * The waves `.github/workflows/_deploy.yml` has a job for. A stage whose stacks need more fails
 * its plan, before anything deploys. Tests hold the workflow and every committed stage to it.
 */
export const DEPLOY_WAVES = 4;

/**
 * The most characters an account's name has: about what a run's page shows of a job's name. A test
 * holds every committed stage to it.
 */
export const ACCOUNT_NAME_LENGTH = 30;

/**
 * What a deploy calls each of a stage's accounts, by account ID. The account's job is named it,
 * because the stacks a job deploys are too long to read in a run's list of jobs.
 */
export function accountNames(stage: StageConfig): Map<string, string> {
  const names = new Map([[stage.shared.account, "shared"]]);
  for (const environment of stage.environments) {
    names.set(environment.frontdoor.account, `frontdoor-${environment.name}`);
    for (const domainAccount of environment.domainAccounts) {
      names.set(
        domainAccount.account,
        `${environment.name}-${domainAccount.name}`,
      );
    }
  }
  return names;
}

/** One account's stacks in one wave, which one job deploys as that account's role. */
export interface AccountDeploy {
  readonly account: string;
  readonly stacks: readonly string[];
}

type PlannedStack = Pick<StackInventory, "name" | "account" | "dependencies">;

/**
 * The order a stage deploys in: each stack in the wave after the last of its dependencies, and
 * each wave's stacks grouped by account, since an account's role deploys only into its own account.
 * Accounts in a wave deploy alongside each other.
 */
export function deployWaves(
  stacks: readonly PlannedStack[],
): AccountDeploy[][] {
  const byName = new Map(stacks.map((stack) => [stack.name, stack]));
  const waveOf = new Map<string, number>();
  const visiting = new Set<string>();

  const place = (name: string): number => {
    const placed = waveOf.get(name);
    if (placed !== undefined) return placed;
    if (visiting.has(name)) {
      throw new Error(
        `The stacks depend on each other in a cycle through ${name}`,
      );
    }
    visiting.add(name);
    const wave =
      Math.max(-1, ...heldValue(byName, name).dependencies.map(place)) + 1;
    visiting.delete(name);
    waveOf.set(name, wave);
    return wave;
  };

  const waves: Map<string, string[]>[] = [];
  for (const stack of stacks) {
    // The account names the GitHub environment variable that holds its role, so it must be one.
    if (!/^\d{12}$/.test(stack.account)) {
      throw new Error(
        `${stack.name} is in "${stack.account}", which is not an account ID`,
      );
    }
    const wave = place(stack.name);
    if (wave >= DEPLOY_WAVES) {
      throw new Error(
        `${stack.name} deploys in wave ${String(wave + 1)}, but the deploy workflow has ${String(DEPLOY_WAVES)}. Add a wave to .github/workflows/_deploy.yml and DEPLOY_WAVES.`,
      );
    }
    const accounts = (waves[wave] ??= new Map());
    const accountStacks = accounts.get(stack.account) ?? [];
    accounts.set(stack.account, [...accountStacks, stack.name]);
  }

  return Array.from({ length: waves.length }, (_, wave) =>
    sortedEntries(Object.fromEntries(waves[wave] ?? [])).map(
      ([account, accountStacks]) => ({ account, stacks: accountStacks }),
    ),
  );
}

/**
 * A stage's plan as the deploy workflow reads it, as GitHub output lines. For each of its wave
 * jobs, `wave<n>=<json>` lists the accounts in the wave, which the job takes as its matrix. A wave
 * with nothing in it is an empty list. Then `deploys=<json>` gives, by wave and account, the
 * account's name and its stacks, space-separated as `cdk deploy` takes them.
 *
 * The matrix holds only the account because GitHub adds every matrix value to the job's name. The
 * name can't take a value from the matrix itself: a wave that is skipped never expands its
 * matrix, and shows the expression as written.
 */
export function waveOutputs(
  stage: StageConfig,
  stacks: readonly PlannedStack[],
): string {
  const names = accountNames(stage);
  const waves = deployWaves(stacks);
  const deploys: Record<string, Record<string, object>> = {};
  const lines = Array.from({ length: DEPLOY_WAVES }, (_, index) => {
    const wave = `wave${String(index + 1)}`;
    const accounts = waves[index] ?? [];
    deploys[wave] = Object.fromEntries(
      accounts.map((deploy) => [
        deploy.account,
        {
          name: heldValue(names, deploy.account),
          stacks: deploy.stacks.join(" "),
        },
      ]),
    );
    return `${wave}=${JSON.stringify(accounts.map((deploy) => deploy.account))}\n`;
  });
  return `${lines.join("")}deploys=${JSON.stringify(deploys)}\n`;
}
