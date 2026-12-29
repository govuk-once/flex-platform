import { cdkApp } from "@repo/infra-constructs";
import { sortedNames } from "@repo/utils/sorted-names";
import type { CloudAssembly } from "aws-cdk-lib/cx-api";
import { assert, describe, expect, it } from "vitest";

import { synthesizedStage } from "../test/helpers.ts";
import { buildApp } from "./build-app.ts";
import { STAGES } from "./config/stages.ts";
import type { EnvironmentConfig, StageConfig } from "./config/types.ts";
import { selectTarget } from "./config/utils/select-target.ts";

// Which environment a stack belongs to: its name, its accounts and their zones. Everything else in
// an environment's config is what it builds.
function identityOf(environment: EnvironmentConfig): Map<string, string> {
  const values = new Map([
    [environment.frontdoor.account, "{frontdoor account}"],
    [environment.frontdoor.zone.name, "{frontdoor zone}"],
    [environment.frontdoor.zone.id, "{frontdoor zone id}"],
  ]);
  for (const { name, account, zone } of environment.domainAccounts) {
    values.set(account, `{${name} account}`);
    values.set(zone.name, `{${name} zone}`);
    values.set(zone.id, `{${name} zone id}`);
  }
  return values;
}

// What an upstream named for a gateway. It is no part of the identity, and may hold the
// environment's name by chance, as a role an upstream names after its staging consumer does.
function upstreamNames(environment: EnvironmentConfig): string[] {
  return environment.domainAccounts.flatMap(({ gateways }) =>
    gateways.flatMap(({ secret, roleArns }) => [
      ...(secret === "create" ? [] : [secret]),
      ...roleArns,
    ]),
  );
}

// An environment's config under an identity no environment has, so nothing could branch on it:
// the config is unchanged, and the name, the accounts and the zones are the test's own. The twin's
// accounts keep the order of the ones they replace, since a policy lists ARNs sorted, and an ARN
// starts with its account.
function twin(environment: EnvironmentConfig): EnvironmentConfig {
  const accounts = sortedNames([
    environment.frontdoor.account,
    ...environment.domainAccounts.map(({ account }) => account),
  ]);
  const twinAccount = (account: string) =>
    String(900000000000 + accounts.indexOf(account));
  return {
    ...environment,
    name: "twin",
    frontdoor: {
      ...environment.frontdoor,
      account: twinAccount(environment.frontdoor.account),
      zone: { name: "twin.flex-edge.example", id: "ZTWINEDGE" },
    },
    domainAccounts: environment.domainAccounts.map((domainAccount, index) => ({
      ...domainAccount,
      account: twinAccount(domainAccount.account),
      zone: {
        name: `twin.flex-${domainAccount.name}.example`,
        id: `ZTWIN${String(index)}`,
      },
    })),
  };
}

// The environment's templates by stack name, with its identity replaced by placeholders.
function templates(
  assembly: CloudAssembly,
  environment: EnvironmentConfig,
): Record<string, unknown> {
  const identity = identityOf(environment);
  const upstream = upstreamNames(environment);
  const accounts = new Set([
    environment.frontdoor.account,
    ...environment.domainAccounts.map(({ account }) => account),
  ]);
  const normalise = (text: string) => {
    let out = text;
    // Before the name is replaced, since the twin has the same ones under another name.
    for (const [index, value] of upstream.entries())
      out = out.replaceAll(value, `{upstream name ${String(index)}}`);
    for (const [value, placeholder] of identity)
      out = out.replaceAll(value, placeholder);
    // The name anywhere, since CDK writes it into IDs with the hyphens taken out. Lambda@Edge's code
    // holds the environment's routes, and a Lambda version's ID and an API deployment's end in a
    // hash of what they deploy, so each of those hashes holds the identity too.
    return out
      .replaceAll(environment.name, "{environment}")
      .replaceAll(environment.name.replaceAll("-", ""), "{environment}")
      .replace(/[0-9a-f]{64}\.zip/g, "{code}.zip")
      .replace(
        /((?:CurrentVersion|Deployment)[0-9A-F]{8})[0-9a-f]{32}/g,
        "$1{hash}",
      );
  };
  return Object.fromEntries(
    assembly.stacks
      // By account, which no two environments share. A name can hold hyphens, so a stack's name
      // doesn't say where its environment's ends.
      .filter((stack) => accounts.has(stack.environment.account))
      .map((stack) => [
        normalise(stack.stackName),
        JSON.parse(normalise(JSON.stringify(stack.template))) as unknown,
      ]),
  );
}

function buildsTheSameAsItsTwin(
  stage: StageConfig,
  environment: EnvironmentConfig,
  assembly: CloudAssembly,
): void {
  const app = cdkApp();
  const twinnedEnvironment = twin(environment);
  const twinned: StageConfig = { ...stage, environments: [twinnedEnvironment] };
  buildApp(app, twinned, selectTarget(twinned, undefined));

  const built = templates(assembly, environment);
  expect(Object.keys(built)).not.toEqual([]);
  expect(templates(app.synth(), twinnedEnvironment)).toEqual(built);
}

// Only config differs between environments, so an environment's config builds the same stacks
// whichever environment it is. One that builds differently, as with `if (prod)`, fails here.
describe("an environment", () => {
  it.each(
    STAGES.flatMap((stage) =>
      stage.environments.map(
        (environment) =>
          [`${stage.name}/${environment.name}`, stage, environment] as const,
      ),
    ),
  )("%s builds the same under another identity", (_, stage, environment) => {
    buildsTheSameAsItsTwin(stage, environment, synthesizedStage(stage));
  });

  it("with a hyphen in its name builds the same under another identity", () => {
    const [stage] = STAGES;
    const [first] = stage?.environments ?? [];
    assert(stage !== undefined && first !== undefined);
    const environment = { ...first, name: "pre-prod" };
    const renamed: StageConfig = { ...stage, environments: [environment] };
    const app = cdkApp();
    buildApp(app, renamed, selectTarget(renamed, undefined));

    buildsTheSameAsItsTwin(renamed, environment, app.synth());
  });
});
