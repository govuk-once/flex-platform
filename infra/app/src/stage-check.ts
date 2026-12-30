/**
 * One deployment GitHub records for a job in a stage's environment: the commit its run deploys,
 * and its latest status, such as `success`, `failure`, `in_progress` or `inactive`.
 */
export interface EnvironmentDeployment {
  readonly sha: string;
  readonly state: string;
}

export type StageCheck =
  /** None of the stage's deployments succeeded, so it has no commit to go back from. */
  | { readonly outcome: "first" }
  /** The stage has `deployed`, which the commit includes, so deploying it goes forward. */
  | { readonly outcome: "includes"; readonly deployed: string }
  /** The stage has `deployed`, which the commit doesn't include, so deploying it would go back. */
  | { readonly outcome: "older"; readonly deployed: string };

/**
 * Everything in a list served in numbered pages from 1, each read once the ones before it are used
 * up. Only an empty page ends the list, since a server may answer one short.
 */
export async function* everyPage<T>(
  read: (page: number) => Promise<readonly T[]>,
): AsyncGenerator<T> {
  for (let page = 1; ; page += 1) {
    const items = await read(page);
    if (items.length === 0) return;
    yield* items;
  }
}

/**
 * Whether a commit may deploy to a stage: only if it includes the commit the stage has, which is
 * the newest deployment that succeeded. Every account job is a deployment of its own, so a commit
 * counts once any one of its jobs succeeds, even if a later wave fails: some of the stage's stacks
 * run it. Deployments come newest first, and are read only as far as the newest that succeeded.
 */
export async function checkStage(
  commit: string,
  deployments:
    AsyncIterable<EnvironmentDeployment> | Iterable<EnvironmentDeployment>,
  /** Whether `commit` includes `ancestor`, as `git merge-base --is-ancestor` answers it. */
  includes: (commit: string, ancestor: string) => boolean | Promise<boolean>,
): Promise<StageCheck> {
  for await (const deployment of deployments) {
    if (deployment.state !== "success") continue;
    const deployed = deployment.sha;
    return (await includes(commit, deployed))
      ? { outcome: "includes", deployed }
      : { outcome: "older", deployed };
  }
  return { outcome: "first" };
}
