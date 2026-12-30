import { isPlatformName } from "@repo/cloudfront-js-utils/is-platform-name";
import { executionRoleName, ROLE_NAME_LENGTH } from "@repo/domain-infra";
import type { TrustedIssuer } from "@repo/frontdoor-shared";
import { assertScheduleName, gatewayFunctionName } from "@repo/gateway-core";
import { gatewayRoleName, holdsScheduleNames } from "@repo/gateway-infra";
import {
  accountOf,
  dnsAllowlist,
  NETWORK_REGION,
  networkZones,
} from "@repo/infra-constructs";

import type {
  DomainAccountConfig,
  DomainConfig,
  EnvironmentConfig,
  GatewayConfig,
  RepositoryConfig,
  StageConfig,
  ZoneConfig,
} from "../types.ts";
import { domainNames, stageDomains } from "./domains.ts";
import { SHARED_TARGET } from "./select-target.ts";
import { trustedIssuers } from "./trusted-issuers.ts";

const ACCOUNT_ID = /^\d{12}$/;

// A DNS name of lowercase labels, with at least one dot, and no trailing dot.
const DOMAIN_NAME =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

// A secret's full ARN, in the gateways' region, ending in the six characters Secrets Manager adds
// to its name. A policy naming the secret without them would match nothing.
const SECRET_ARN = new RegExp(
  String.raw`^arn:aws:secretsmanager:${NETWORK_REGION}:\d{12}:secret:[\w/+=.@-]+-[A-Za-z0-9]{6}$`,
);

// A role's ARN, with no wildcard.
const ROLE_ARN = /^arn:aws:iam::\d{12}:role\/[\w+=,.@/-]+$/;

// A REST API's ARN in the gateways' region, by its ID, with no stage, method or path after it.
const PRIVATE_API_ARN = new RegExp(
  String.raw`^arn:aws:execute-api:${NETWORK_REGION}:\d{12}:([a-z0-9]{10})$`,
);

// The names API Gateway gives its APIs in the gateways' region. The network's `execute-api`
// endpoint has private DNS, so every one of them resolves to it, whichever API it names.
const API_GATEWAY_NAMES = `.execute-api.${NETWORK_REGION}.amazonaws.com`;

// A Route 53 hosted zone ID, as the console shows it, without `/hostedzone/`.
const ZONE_ID = /^Z[0-9A-Z]{1,31}$/;

// ACM limits a certificate's first domain name to 64 characters. The frontdoor's certificate and
// the shared account's are each for their zone's apex, and a domain account's is the wildcard
// under its zone.
const CERTIFICATE_NAME_LENGTH = 64;

// GitHub's `<owner>/<repository>`. An owner is letters, digits and hyphens. A repository may hold
// dots and underscores too.
const REPOSITORY_NAME =
  /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;

// One of GitHub's IDs as a token's claim holds it: digits, with no leading zero. Anything else
// would never equal a claim, and the repository could release nothing, with nothing to say why.
const GITHUB_ID = /^[1-9]\d*$/;

interface AccountUse {
  readonly account: string;
  readonly usedBy: string;
}

// Throws on the first problem. Every stage is checked, whichever one is being synthesized, so a
// mistake in one stage's config can't wait for that stage's deploy to be found.
export function validateStages(stages: readonly StageConfig[]): void {
  checkNames(
    "stage",
    stages.map((stage) => stage.name),
  );
  // Every stage's, so no environment in any stage can name one in its issuers.
  const testUserPools = checkTestUserPools(stages);
  for (const stage of stages) {
    checkZone(`${stage.name} shared zone`, stage.shared.zone, (name) => name);
    checkNames(
      `${stage.name} environment`,
      stage.environments.map((environment) => environment.name),
    );
    for (const environment of stage.environments) {
      if (environment.name === SHARED_TARGET) {
        throw new Error(
          `${stage.name}: no environment may be named ${SHARED_TARGET}, which is the target that builds the shared account's stacks`,
        );
      }
      // Its gateways' names would hold every other environment's schedules', which domains may
      // invoke and the network's endpoints let through as a gateway's.
      if (holdsScheduleNames(environment.name)) {
        throw new Error(
          `${stage.name}: no environment may be named schedule, or start schedule-, since its gateways' names would hold every gateway schedule's`,
        );
      }
      checkNames(
        `${stage.name}/${environment.name} domain account`,
        environment.domainAccounts.map((domainAccount) => domainAccount.name),
      );

      // Unique across the environment, not just the account: the Frontdoor routes by name.
      checkNames(
        `${stage.name}/${environment.name} domain`,
        domainNames(environment),
      );

      checkEnvironment(
        `${stage.name}/${environment.name}`,
        environment,
        testUserPools,
      );
      checkDomains(`${stage.name}/${environment.name}`, environment);
    }
    checkStageDomains(stage);
    checkRelease(stage);
  }
  checkRepositoryStages(stages);
  checkUpstreamAccounts(stages, checkAccounts(accountUses(stages)));
}

// One domain, one repository, wherever the stage hosts it: one upload goes through every
// environment, so whoever may release it in one may release it in all.
function checkStageDomains(stage: StageConfig): void {
  const byName = new Map<string, DomainConfig>();
  for (const environment of stage.environments) {
    for (const { domains } of environment.domainAccounts) {
      for (const domain of domains) {
        const first = byName.get(domain.name);
        if (first === undefined) {
          byName.set(domain.name, domain);
        } else if (!sameRepository(first.repository, domain.repository)) {
          throw new Error(
            `${stage.name}/${environment.name}: the domain ${domain.name} has a repository other than the one ${stage.name} gives it elsewhere, and one repository releases it everywhere`,
          );
        }
      }
    }
  }
  for (const { name, repository } of byName.values()) {
    if (repository !== null) {
      checkRepository(`${stage.name} ${name} domain`, repository);
    }
  }
}

// One repository, one stage. A job chooses which stage it asks for, and stages may name an
// environment alike, so a repository in two could release to one with what it was given for the
// other. By GitHub's ID, which a renamed repository keeps.
function checkRepositoryStages(stages: readonly StageConfig[]): void {
  const stageOf = new Map<string, string>();
  for (const stage of stages) {
    for (const { name, repository } of stageDomains(stage)) {
      if (repository === null) continue;
      const other = stageOf.get(repository.id);
      if (other !== undefined && other !== stage.name) {
        throw new Error(
          `${stage.name} ${name} domain: its repository ${repository.name}, ${repository.id}, is one of ${other}'s too, and a repository releases to one stage`,
        );
      }
      stageOf.set(repository.id, stage.name);
    }
  }
}

function sameRepository(
  a: RepositoryConfig | null,
  b: RepositoryConfig | null,
): boolean {
  return a === null || b === null
    ? a === b
    : a.name === b.name && a.id === b.id && a.ownerId === b.ownerId;
}

function checkRepository(
  at: string,
  { name, id, ownerId }: RepositoryConfig,
): void {
  if (!REPOSITORY_NAME.test(name)) {
    throw new Error(
      `${at}: its repository ${JSON.stringify(name)} must be <owner>/<repository>`,
    );
  }
  for (const [what, value] of [
    ["repository's ID", id],
    ["repository's owner's ID", ownerId],
  ] as const) {
    if (!GITHUB_ID.test(value)) {
      throw new Error(
        `${at}: its ${what} ${JSON.stringify(value)} must be digits, as GitHub gives it`,
      );
    }
  }
}

// Code enters a stage where an environment publishes, and reaches every other by promotion. So
// each promotion names another of the stage's environments, the promotions lead back to one that
// publishes, and a domain is hosted wherever it would be promoted from.
function checkRelease(stage: StageConfig): void {
  const environments = new Map(
    stage.environments.map((environment) => [environment.name, environment]),
  );
  for (const environment of stage.environments) {
    if (environment.release === "publish") continue;
    const at = `${stage.name}/${environment.name}`;
    const { promoteFrom } = environment.release;
    const source = environments.get(promoteFrom);
    if (source === undefined || source === environment) {
      throw new Error(
        `${at}: it promotes from ${JSON.stringify(promoteFrom)}, which must be another environment of ${stage.name}`,
      );
    }

    if (promotesInACircle(environments, environment)) {
      throw new Error(
        `${at}: its promotions never reach an environment that publishes`,
      );
    }

    const promotable = new Set(domainNames(source));
    for (const domain of domainNames(environment)) {
      if (!promotable.has(domain)) {
        throw new Error(
          `${at}: the domain ${domain} is not hosted in ${promoteFrom}, which it would be promoted from`,
        );
      }
    }
  }
}

// Whether following an environment's promotions comes back to one already passed. A promotion
// from an environment the stage doesn't have ends the walk: that is reported as its own problem.
function promotesInACircle(
  environments: ReadonlyMap<string, EnvironmentConfig>,
  environment: EnvironmentConfig,
): boolean {
  const seen = new Set<string>();
  let from: EnvironmentConfig | undefined = environment;
  while (from !== undefined && from.release !== "publish") {
    if (seen.has(from.name)) return true;
    seen.add(from.name);
    from = environments.get(from.release.promoteFrom);
  }
  return false;
}

function checkEnvironment(
  at: string,
  environment: EnvironmentConfig,
  testUserPools: ReadonlySet<string>,
): void {
  checkZone(`${at} frontdoor zone`, environment.frontdoor.zone, (name) => name);
  for (const domainAccount of environment.domainAccounts) {
    checkZone(
      `${at} ${domainAccount.name} domain account zone`,
      domainAccount.zone,
      (name) => `*.${name}`,
    );
    checkNetwork(
      `${at} ${domainAccount.name} domain account network`,
      domainAccount,
    );
    checkGateways(
      `${at} ${domainAccount.name} domain account`,
      environment,
      domainAccount,
    );
  }
  checkTrust(at, environment, testUserPools);
}

// A test user's username is whatever its creator chose, and the edge passes it on as the caller's
// pairwise ID. So an environment trusts test users only through its `testing`, never
// by naming a test user pool in its issuers.
function checkTrust(
  at: string,
  environment: EnvironmentConfig,
  testUserPools: ReadonlySet<string>,
): void {
  for (const issuer of environment.frontdoor.issuers) {
    checkIssuer(at, issuer);
    if (testUserPools.has(issuer.issuer)) {
      throw new Error(
        `${at}: the issuer ${issuer.issuer} is a test user pool, which an environment trusts only through its testing.userIssuer`,
      );
    }
  }
  if (trustedIssuers(environment).length === 0) {
    throw new Error(`${at}: the frontdoor needs at least one trusted issuer`);
  }
}

// Each stage has one test user pool, in its shared account. So every environment of a stage that
// trusts test users names the same pool, and no two stages name one, which would let one stage's
// test users into another. Answers every stage's pool, by issuer.
function checkTestUserPools(stages: readonly StageConfig[]): Set<string> {
  const stageOf = new Map<string, string>();
  for (const stage of stages) {
    let pool: string | undefined;
    for (const environment of stage.environments) {
      if (environment.testing === null) continue;
      const testUserIssuer = environment.testing.userIssuer;
      const at = `${stage.name}/${environment.name}`;
      checkIssuer(`${at} test user issuer`, testUserIssuer);
      if (pool !== undefined && pool !== testUserIssuer.issuer) {
        throw new Error(
          `${at}: its test user issuer is not the one ${stage.name}'s other environments name, and a stage has one test user pool`,
        );
      }
      pool = testUserIssuer.issuer;
    }
    if (pool === undefined) continue;
    const other = stageOf.get(pool);
    if (other !== undefined) {
      throw new Error(
        `${stage.name}: its test user issuer ${pool} is ${other}'s too, and each stage's test user pool is its own`,
      );
    }
    stageOf.set(pool, stage.name);
  }
  return new Set(stageOf.keys());
}

function checkIssuer(at: string, { issuer, clientIds }: TrustedIssuer): void {
  if (!issuer.startsWith("https://")) {
    throw new Error(
      `${at}: the issuer ${JSON.stringify(issuer)} must be an https URL`,
    );
  }
  if (clientIds.length === 0) {
    throw new Error(`${at}: the issuer ${issuer} names no app client`);
  }
}

// The environment's and the domain's names are each valid alone, but together can pass IAM's limit
// on the execution role's name, the longest of a domain's names that Lambda or IAM limits.
function checkDomains(at: string, environment: EnvironmentConfig): void {
  for (const domain of domainNames(environment)) {
    const roleName = executionRoleName(environment.name, domain);

    if (roleName.length > ROLE_NAME_LENGTH) {
      throw new Error(
        `${at} ${domain} domain: its execution role's name ${roleName} is longer than IAM's ${ROLE_NAME_LENGTH} characters`,
      );
    }
  }
}

// The network construct refuses what it can't lay out; checked here so every stage's config is.
function checkNetwork(at: string, { network }: DomainAccountConfig): void {
  try {
    networkZones(network.availabilityZones);
  } catch (error) {
    throw new Error(`${at}: ${(error as Error).message}`, { cause: error });
  }
}

// A gateway's id names its function, and each name it connects to goes on the DNS allowlist, so both
// are checked here for every stage, as the network checks them for the one it builds.
function checkGateways(
  at: string,
  environment: EnvironmentConfig,
  { gateways }: DomainAccountConfig,
): void {
  checkNames(
    `${at} gateway`,
    gateways.map(({ id }) => id),
  );
  for (const gateway of gateways) {
    const { id, hostnames } = gateway;
    try {
      gatewayFunctionName(environment.name, id);
      gatewayRoleName(environment.name, id);
      if (hostnames.length === 0) {
        throw new Error(
          "it names no hostname, so it couldn't reach its upstream",
        );
      }
      dnsAllowlist(hostnames);
    } catch (error) {
      throw new Error(`${at} ${id} gateway: ${(error as Error).message}`, {
        cause: error,
      });
    }
    checkUpstreamAccess(`${at} ${id} gateway`, gateway);
    checkPrivateApis(`${at} ${id} gateway`, gateway);
    checkSchedules(`${at} ${id} gateway`, gateway);
  }
}

// Each ARN feeds an endpoint's policy and the gateway's role exactly, so one that can't match
// what it names would leave the gateway refused, with nothing to say why.
function checkUpstreamAccess(
  at: string,
  { secret, target, roleArns }: GatewayConfig,
): void {
  if (secret !== "create" && !SECRET_ARN.test(secret)) {
    throw new Error(
      `${at}: ${JSON.stringify(secret)} is not a secret's full ARN in ${NETWORK_REGION}, ending in the six characters Secrets Manager adds`,
    );
  }
  if (target === "") {
    throw new Error(`${at}: its target is empty; use null for none`);
  }
  for (const arn of roleArns) {
    if (!ROLE_ARN.test(arn)) {
      throw new Error(
        `${at}: ${JSON.stringify(arn)} is not a role's ARN, without a wildcard`,
      );
    }
  }
  if (new Set(roleArns).size !== roleArns.length) {
    throw new Error(`${at}: a role ARN is listed more than once`);
  }
}

// A schedule's function is held by DNS Firewall to the names its gateway's are, so a target with
// any other host would be refused as the script calls it, with nothing to say why. Which schedules
// there are is the gateway's configuration's to say, which the stack compares with this.
function checkSchedules(
  at: string,
  { hostnames, schedules = {} }: GatewayConfig,
): void {
  const names = dnsAllowlist(hostnames);
  for (const [name, { target }] of Object.entries(schedules)) {
    const where = `${at} ${name} schedule`;
    try {
      assertScheduleName(name);
    } catch (error) {
      throw new Error(`${where}: ${(error as Error).message}`, {
        cause: error,
      });
    }
    let url: URL;
    try {
      url = new URL(target);
    } catch {
      throw new Error(
        `${where}: its target, ${JSON.stringify(target)}, is not a URL`,
      );
    }
    if (url.protocol !== "https:") {
      throw new Error(`${where}: its target, ${target}, is not https`);
    }
    if (!names.includes(url.hostname)) {
      throw new Error(
        `${where}: its target's host, ${url.hostname}, is not in the gateway's hostnames`,
      );
    }
  }
}

// A private API is reached through the network's `execute-api` endpoint and no other way, so
// everything that route needs is checked together: a gateway in the tier that reaches the
// endpoint, a role the endpoint lets through, and the API's name on the DNS allowlist. The
// endpoint answers for every name API Gateway gives an API, so one that isn't a private API named
// here would be refused by it, with nothing to say why.
function checkPrivateApis(
  at: string,
  { hostnames, placement, roleArns, privateApiArns }: GatewayConfig,
): void {
  // As the allowlist holds them: lowercased, with no trailing dot.
  const names = dnsAllowlist(hostnames);
  const privateNames = new Set<string>();
  for (const arn of privateApiArns) {
    const apiId = PRIVATE_API_ARN.exec(arn)?.[1];
    if (apiId === undefined) {
      throw new Error(
        `${at}: ${JSON.stringify(arn)} is not a private API's ARN in ${NETWORK_REGION}, by its ID alone, such as arn:aws:execute-api:${NETWORK_REGION}:111122223333:a1b2c3d4e5`,
      );
    }
    const name = `${apiId}${API_GATEWAY_NAMES}`;
    if (privateNames.has(name)) {
      throw new Error(`${at}: a private API's ARN is listed more than once`);
    }
    privateNames.add(name);
    if (!names.includes(name)) {
      throw new Error(
        `${at}: it calls the private API ${apiId}, so its hostnames must list ${name}`,
      );
    }
  }
  if (privateApiArns.length > 0 && placement !== "isolated") {
    throw new Error(
      `${at}: it calls a private API, which only an isolated gateway reaches`,
    );
  }
  if (privateApiArns.length > 0 && roleArns.length === 0) {
    throw new Error(
      `${at}: it calls a private API, which is reached only as a role it names in roleArns`,
    );
  }
  for (const name of names) {
    if (name.endsWith(API_GATEWAY_NAMES) && !privateNames.has(name)) {
      throw new Error(
        `${at}: ${JSON.stringify(name)} resolves to the network's execute-api endpoint, which reaches only the private APIs named in privateApiArns. A public API is called at its custom domain name`,
      );
    }
  }
}

function checkZone(
  at: string,
  zone: ZoneConfig,
  certificateName: (zoneName: string) => string,
): void {
  if (!DOMAIN_NAME.test(zone.name)) {
    throw new Error(
      `${at}: ${JSON.stringify(zone.name)} must be a DNS name of lowercase labels with at least one dot`,
    );
  }
  if (!ZONE_ID.test(zone.id)) {
    throw new Error(
      `${at}: ${JSON.stringify(zone.id)} is not a hosted zone ID, such as Z0411378AOM55J0BQQZI`,
    );
  }
  const name = certificateName(zone.name);
  if (name.length > CERTIFICATE_NAME_LENGTH) {
    throw new Error(
      `${at}: its certificate's name, ${name}, is longer than ACM's ${CERTIFICATE_NAME_LENGTH} characters`,
    );
  }
}

// A name becomes part of resource names and DNS labels, and picks out one entry.
function checkNames(kind: string, names: readonly string[]): void {
  const seen = new Set<string>();
  for (const name of names) {
    if (!isPlatformName(name)) {
      throw new Error(
        `The ${kind} name ${JSON.stringify(name)} must be 1 to 32 lowercase letters, digits and hyphens, starting with a letter and not ending with a hyphen`,
      );
    }
    if (seen.has(name)) {
      throw new Error(`The ${kind} name ${name} is used more than once`);
    }
    seen.add(name);
  }
}

// Every account in every stage, with where it's used.
function accountUses(stages: readonly StageConfig[]): AccountUse[] {
  return stages.flatMap((stage) => [
    { account: stage.shared.account, usedBy: `${stage.name} shared account` },
    ...stage.environments.flatMap((environment) => {
      const at = `${stage.name}/${environment.name}`;
      return [
        {
          account: environment.frontdoor.account,
          usedBy: `${at} frontdoor account`,
        },
        ...environment.domainAccounts.map((domainAccount) => ({
          account: domainAccount.account,
          usedBy: `${at} ${domainAccount.name} domain account`,
        })),
      ];
    }),
  ]);
}

// An account is used in exactly one place, in exactly one stage. A stage only trusts its own
// accounts, so an account used twice would let a change to one place reach the other. Answers each
// account's use.
function checkAccounts(uses: readonly AccountUse[]): Map<string, string> {
  const firstUse = new Map<string, string>();
  for (const { account, usedBy } of uses) {
    if (!ACCOUNT_ID.test(account)) {
      throw new Error(
        `${usedBy}: ${JSON.stringify(account)} is not a 12-digit account ID`,
      );
    }
    const existing = firstUse.get(account);
    if (existing !== undefined) {
      throw new Error(
        `${usedBy}: account ${account} is already the ${existing}`,
      );
    }
    firstUse.set(account, usedBy);
  }
  return firstUse;
}

// Every gateway in every stage, with where it is.
function placedGateways(
  stages: readonly StageConfig[],
): { at: string; gateway: GatewayConfig }[] {
  return stages.flatMap((stage) =>
    stage.environments.flatMap((environment) =>
      environment.domainAccounts.flatMap(({ name, gateways }) =>
        gateways.map((gateway) => ({
          at: `${stage.name}/${environment.name} ${name} domain account ${gateway.id} gateway`,
          gateway,
        })),
      ),
    ),
  );
}

// An upstream is never one of the platform's own, so an ARN in an account of any stage's is a
// mistake, and one that would let the gateway act on what the platform runs there. A secret the
// gateway's stack creates is named by no ARN.
function checkUpstreamAccounts(
  stages: readonly StageConfig[],
  platformAccounts: ReadonlyMap<string, string>,
): void {
  for (const { at, gateway } of placedGateways(stages)) {
    const { secret, roleArns, privateApiArns } = gateway;
    const named = [
      ...(secret === "create" ? [] : [["secret", secret] as const]),
      ...roleArns.map((arn) => ["roleArns", arn] as const),
      ...privateApiArns.map((arn) => ["privateApiArns", arn] as const),
    ];
    for (const [field, arn] of named) {
      const usedBy = platformAccounts.get(accountOf(arn));
      if (usedBy !== undefined) {
        throw new Error(
          `${at}: its ${field} names ${arn}, which is in the ${usedBy}, and an upstream is never in an account of the platform's`,
        );
      }
    }
  }
}
