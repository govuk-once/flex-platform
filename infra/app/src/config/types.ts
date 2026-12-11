import type { TrustedIssuer } from "@repo/frontdoor-shared";
import type { Placement } from "@repo/infra-constructs";

// Everything that differs between stages and environments is a value here. Constructs receive
// these values, never a stage or environment name to branch on.

// Names are used in resource names and DNS labels, so each is a lowercase DNS label.

/**
 * A delegated public hosted zone the platform team created in one of our accounts. An account
 * writes records only into its own zone. It isn't ours to create, so config names it.
 */
export interface ZoneConfig {
  /** Such as `production.flex-domain00.once.service.gov.uk`, with no trailing dot. */
  readonly name: string;
  /** Such as `Z0411378AOM55J0BQQZI`, without `/hostedzone/`. */
  readonly id: string;
}

/** The domain account's network, which its domains and gateways run in. */
export interface NetworkConfig {
  /**
   * Such as `["eu-west-2a", "eu-west-2b"]`, in any order. Each has its own NAT gateway, and each
   * keeps its subnets' ranges whatever else is listed.
   */
  readonly availabilityZones: readonly string[];
}

/**
 * A gateway deployed in a domain account, with the names it connects to in that environment. They
 * join the account's DNS allowlist, which is VPC-wide: every workload in the network may resolve
 * every name on it.
 */
export interface GatewayConfig {
  /** As in its package's name, `@repo/gateway-service-<id>`. */
  readonly id: string;
  /**
   * Exact hostnames it connects to: its upstream's API, and any host it takes a token from. Never
   * a name read from a secret or a request, unless it is also here.
   */
  readonly hostnames: readonly string[];
  /**
   * The subnets it runs in: `private` reaches its upstream through NAT, `isolated` reaches only
   * the network's endpoints, for an upstream reached privately.
   */
  readonly placement: Placement;
  /**
   * The secret it reads its credentials from, `FLEX_UPSTREAM_SECRET_ARN`: `"create"` for one its
   * stack creates, empty, for a person to fill, or an upstream's own, by its full ARN, with the six
   * characters Secrets Manager adds to the name. Either is in the gateway's region.
   */
  readonly secret: "create" | `arn:aws:secretsmanager:${string}`;
  /**
   * `FLEX_UPSTREAM_TARGET`, or `null` where the driver takes the target from the secret.
   */
  readonly target: string | null;
  /** The roles it assumes to sign as, by ARN, such as an upstream's for `sigV4`. */
  readonly roleArns: readonly string[];
  /**
   * The private API Gateway APIs it calls, each by ARN with no stage or path, such as
   * `arn:aws:execute-api:eu-west-2:111122223333:a1b2c3d4e5`. An `isolated` gateway reaches one
   * through the network's `execute-api` endpoint, signing as one of `roleArns`. Empty for an
   * upstream that isn't one.
   */
  readonly privateApiArns: readonly string[];
  /**
   * Each schedule the gateway's configuration declares, by its name there. Every one codegen
   * writes in the gateway's manifest has an entry, and nothing else does.
   */
  readonly schedules?: Readonly<Record<string, GatewayScheduleConfig>>;
}

export interface GatewayScheduleConfig {
  /**
   * `FLEX_SCHEDULE_TARGET`: where the schedule's script calls, an https URL whose host is in the
   * gateway's `hostnames`. It may be the same as the gateway's own `target`, and is written again
   * where it is.
   */
  readonly target: string;
}

/**
 * A domain an account hosts: the domain as `domains.ts` defines it, or with `disabled: true`. A
 * disabled domain keeps its stack, and with it its API, its host, its logs and its name, but the
 * Frontdoor routes nothing to it: a request for it gets the 404 an unknown domain gets. Enabling it
 * again recreates nothing.
 */
export interface HostedDomainConfig extends DomainConfig {
  readonly disabled?: true;
}

export interface DomainAccountConfig {
  readonly name: string;
  readonly account: string;
  /** The domains the account hosts in this environment, disabled ones included. */
  readonly domains: readonly HostedDomainConfig[];
  /** Each domain answers at `<domain>.<zone>`, under one wildcard certificate. */
  readonly zone: ZoneConfig;
  readonly network: NetworkConfig;
  /** The gateways deployed in the account, in this environment. */
  readonly gateways: readonly GatewayConfig[];
}

/**
 * The GitHub repository whose pipeline may release a domain's code. GitHub's IDs are what is
 * checked: a repository keeps them when it is renamed or transferred, and one created later
 * under the same name has others.
 */
export interface RepositoryConfig {
  /** `<owner>/<repository>`, for people to read. Nothing is checked against it. */
  readonly name: string;
  /** GitHub's ID for the repository, in digits, as its tokens' `repository_id` claim has it. */
  readonly id: string;
  /** GitHub's ID for the repository's owner, as its tokens' `repository_owner_id` claim has it. */
  readonly ownerId: string;
}

/**
 * A domain, and who may release it. The same wherever a stage hosts it, since one upload goes
 * through every environment that does.
 */
export interface DomainConfig {
  readonly name: string;
  /** `null` until the domain's repository exists. Nothing can release the domain until then. */
  readonly repository: RepositoryConfig | null;
}

/**
 * How a domain's code reaches an environment: `"publish"` where a pipeline uploads new code and
 * releases it, or `promoteFrom` another of the stage's environments, where only code already
 * released there can follow.
 */
export type ReleaseConfig = "publish" | PromoteConfig;

export interface PromoteConfig {
  /** The environment, in the same stage, whose released code this one takes. */
  readonly promoteFrom: string;
}

export interface SharedConfig {
  readonly account: string;
  /**
   * The shared account's zone. The stage's management distribution answers at its apex, so its
   * name is held to a certificate's length.
   */
  readonly zone: ZoneConfig;
}

export interface FrontdoorConfig {
  readonly account: string;
  /** The edge answers at this zone's apex. */
  readonly zone: ZoneConfig;
  /**
   * The user pools and app clients whose tokens the edge lets through. Never a test user pool: an
   * environment trusts one only through its `testing`.
   */
  readonly issuers: readonly TrustedIssuer[];
}

/**
 * What an environment has for testing it from outside the platform. Test users and mock gateways
 * come as a set: the mocks are there for test users.
 */
export interface TestingConfig {
  /**
   * The stage's test user pool and its client, whose users the edge lets through too. The pool is
   * in the stage's shared account, and Cognito generates both IDs, so it can be named only once it
   * exists.
   */
  readonly userIssuer: TrustedIssuer;
  /**
   * Every gateway in the environment gets a mock beside it. Always `true`: an environment with
   * test users has mock gateways, and one without has neither. It is written out so that config
   * says the mocks are deployed, rather than leaving it to be inferred from `testing`.
   */
  readonly mockGateways: true;
}

export interface EnvironmentConfig {
  readonly name: string;
  readonly release: ReleaseConfig;
  readonly domainAccounts: readonly DomainAccountConfig[];
  readonly frontdoor: FrontdoorConfig;
  /** Test users and mock gateways, or `null`. Never set where real users reach the environment. */
  readonly testing: TestingConfig | null;
}

export interface StageConfig {
  readonly name: string;
  readonly shared: SharedConfig;
  readonly environments: readonly EnvironmentConfig[];
}
