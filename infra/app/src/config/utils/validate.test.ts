import type { TrustedIssuer } from "@repo/frontdoor-shared";
import { describe, expect, it } from "vitest";

import {
  domain,
  domainAccount,
  FIXTURE_STAGES,
  FRONTDOOR,
  OWN_SECRET_GATEWAY,
  PRIVATE_API_GATEWAY,
  REPOSITORY,
  shared,
  TEST_USERS,
  UDP,
} from "../../../test/helpers.ts";
import type {
  DomainAccountConfig,
  EnvironmentConfig,
  FrontdoorConfig,
  GatewayConfig,
  HostedDomainConfig,
  RepositoryConfig,
  StageConfig,
  TestingConfig,
  ZoneConfig,
} from "../types.ts";
import { validateStages } from "./validate.ts";

const MAIN_DOMAIN_ACCOUNT: DomainAccountConfig = {
  ...domainAccount("sandbox", "main", "100000000003"),
  domains: [domain("domain-a")],
};

const ENVIRONMENT: EnvironmentConfig = {
  name: "sandbox",
  release: "publish",
  domainAccounts: [MAIN_DOMAIN_ACCOUNT],
  frontdoor: FRONTDOOR,
  testing: null,
};

const STAGE: StageConfig = {
  name: "platform-dev",
  shared: shared("100000000001"),
  environments: [ENVIRONMENT],
};

// A second stage with accounts of its own, to put beside STAGE.
const OTHER_STAGE: StageConfig = {
  name: "platform-prod",
  shared: shared("300000000001"),
  environments: [
    {
      name: "prod",
      release: "publish",
      domainAccounts: [domainAccount("prod", "main", "300000000003")],
      frontdoor: { ...FRONTDOOR, account: "300000000002" },
      testing: null,
    },
  ],
};

function withEnvironments(
  environments: readonly EnvironmentConfig[],
): StageConfig {
  return { ...STAGE, environments };
}

function withEnvironment(environment: Partial<EnvironmentConfig>): StageConfig {
  return withEnvironments([{ ...ENVIRONMENT, ...environment }]);
}

function withFrontdoor(frontdoor: Partial<FrontdoorConfig>): StageConfig {
  return withEnvironment({ frontdoor: { ...FRONTDOOR, ...frontdoor } });
}

describe("validateStages", () => {
  it("accepts the fixture stages", () => {
    expect(() => validateStages(FIXTURE_STAGES)).not.toThrow();
  });

  describe("names", () => {
    const LONGEST = `a${"b".repeat(31)}`;

    it.each(["d", "d1", "dev-1", LONGEST])("accepts the name %j", (name) => {
      expect(() => validateStages([{ ...STAGE, name }])).not.toThrow();
    });

    it.each([
      "",
      `${LONGEST}c`,
      "Platform-Dev",
      "platform_dev",
      "platform.dev",
      "1dev",
      "-dev",
      "dev-",
    ])("refuses the stage name %j", (name) => {
      expect(() => validateStages([{ ...STAGE, name }])).toThrow(
        `The stage name ${JSON.stringify(name)} must be 1 to 32 lowercase letters`,
      );
    });

    it("refuses a stage name used twice", () => {
      expect(() =>
        validateStages([STAGE, { ...OTHER_STAGE, name: STAGE.name }]),
      ).toThrow("The stage name platform-dev is used more than once");
    });

    it("refuses an invalid environment name", () => {
      expect(() =>
        validateStages([withEnvironment({ name: "Sandbox" })]),
      ).toThrow('The platform-dev environment name "Sandbox" must be');
    });

    // It's the target that builds the shared account's stacks.
    it("refuses an environment named shared", () => {
      expect(() =>
        validateStages([withEnvironment({ name: "shared" })]),
      ).toThrow("platform-dev: no environment may be named shared");
    });

    it.each(["schedule", "schedule-dev"])(
      "refuses an environment named %s, whose gateways' names would hold every schedule's",
      (name) => {
        expect(() => validateStages([withEnvironment({ name })])).toThrow(
          "platform-dev: no environment may be named schedule, or start schedule-",
        );
      },
    );

    it("refuses an invalid domain account name", () => {
      const domainAccounts = [domainAccount("sandbox", "Main", "100000000003")];
      expect(() =>
        validateStages([withEnvironment({ domainAccounts })]),
      ).toThrow('The platform-dev/sandbox domain account name "Main" must be');
    });

    it("refuses an environment name used twice in a stage", () => {
      const second = {
        ...ENVIRONMENT,
        frontdoor: { ...FRONTDOOR, account: "100000000004" },
        domainAccounts: [domainAccount("sandbox", "main", "100000000005")],
      };
      expect(() =>
        validateStages([{ ...STAGE, environments: [ENVIRONMENT, second] }]),
      ).toThrow(
        "The platform-dev environment name sandbox is used more than once",
      );
    });

    it("refuses a domain account name used twice in an environment", () => {
      const domainAccounts = [
        domainAccount("sandbox", "main", "100000000003"),
        domainAccount("sandbox", "main", "100000000004"),
      ];
      expect(() =>
        validateStages([withEnvironment({ domainAccounts })]),
      ).toThrow(
        "The platform-dev/sandbox domain account name main is used more than once",
      );
    });
  });

  describe("zones", () => {
    function withFrontdoorZone(zone: Partial<ZoneConfig>): StageConfig {
      return withFrontdoor({ zone: { ...FRONTDOOR.zone, ...zone } });
    }

    function withDomainZone(zone: Partial<ZoneConfig>): StageConfig {
      return withEnvironment({
        domainAccounts: [
          {
            ...MAIN_DOMAIN_ACCOUNT,
            zone: { ...MAIN_DOMAIN_ACCOUNT.zone, ...zone },
          },
        ],
      });
    }

    it.each(["dev.flex.example", "a.b", "x-1.y2.example"])(
      "accepts the name %j",
      (name) => {
        expect(() =>
          validateStages([withFrontdoorZone({ name })]),
        ).not.toThrow();
      },
    );

    it.each([
      "example",
      "Dev.flex.example",
      "dev..flex",
      "-dev.flex",
      "dev.flex.",
    ])("refuses the name %j", (name) => {
      expect(() => validateStages([withFrontdoorZone({ name })])).toThrow(
        `platform-dev/sandbox frontdoor zone: ${JSON.stringify(name)} must be a DNS name`,
      );
    });

    it.each(["/hostedzone/Z0411378AOM55J0BQQZI", "z0411378", "Z", ""])(
      "refuses the ID %j",
      (id) => {
        expect(() => validateStages([withDomainZone({ id })])).toThrow(
          `platform-dev/sandbox main domain account zone: ${JSON.stringify(id)} is not a hosted zone ID`,
        );
      },
    );

    // ACM's 64 characters: the apex itself for the frontdoor, the wildcard for a domain account.
    it("keeps the frontdoor's apex within a certificate's name", () => {
      const name = `${"a".repeat(56)}.example`;
      expect(name).toHaveLength(64);
      expect(() => validateStages([withFrontdoorZone({ name })])).not.toThrow();
      expect(() =>
        validateStages([withFrontdoorZone({ name: `a${name}` })]),
      ).toThrow(
        `platform-dev/sandbox frontdoor zone: its certificate's name, a${name}, is longer than ACM's 64 characters`,
      );
    });

    it("holds the shared account's zone to the same rules", () => {
      const withSharedZone = (zone: Partial<ZoneConfig>): StageConfig => ({
        ...STAGE,
        shared: { ...STAGE.shared, zone: { ...STAGE.shared.zone, ...zone } },
      });
      const name = `${"a".repeat(56)}.example`;

      expect(() => validateStages([withSharedZone({ name })])).not.toThrow();
      expect(() =>
        validateStages([withSharedZone({ name: "shared" })]),
      ).toThrow('platform-dev shared zone: "shared" must be a DNS name');
      expect(() => validateStages([withSharedZone({ id: "z1" })])).toThrow(
        'platform-dev shared zone: "z1" is not a hosted zone ID',
      );
      // The management distribution's certificate is for the apex, as the frontdoor's is.
      expect(() =>
        validateStages([withSharedZone({ name: `a${name}` })]),
      ).toThrow(
        `platform-dev shared zone: its certificate's name, a${name}, is longer than ACM's 64 characters`,
      );
    });

    it("keeps a domain account's wildcard within a certificate's name", () => {
      const name = `${"a".repeat(54)}.example`;
      expect(`*.${name}`).toHaveLength(64);
      expect(() => validateStages([withDomainZone({ name })])).not.toThrow();
      expect(() =>
        validateStages([withDomainZone({ name: `a${name}` })]),
      ).toThrow(
        `platform-dev/sandbox main domain account zone: its certificate's name, *.a${name}, is longer than ACM's 64 characters`,
      );
    });
  });

  describe("the frontdoor", () => {
    it("needs an issuer", () => {
      expect(() => validateStages([withFrontdoor({ issuers: [] })])).toThrow(
        "platform-dev/sandbox: the frontdoor needs at least one trusted issuer",
      );
    });

    it("refuses an issuer that is not an https URL", () => {
      const issuers = [{ issuer: "http://example", clientIds: ["c"] }];
      expect(() => validateStages([withFrontdoor({ issuers })])).toThrow(
        'platform-dev/sandbox: the issuer "http://example" must be an https URL',
      );
    });

    it("refuses an issuer with no app client", () => {
      const issuers = [{ issuer: "https://example", clientIds: [] }];
      expect(() => validateStages([withFrontdoor({ issuers })])).toThrow(
        "platform-dev/sandbox: the issuer https://example names no app client",
      );
    });
  });

  describe("test users", () => {
    const testing = (userIssuer: TrustedIssuer): TestingConfig => ({
      userIssuer,
      mockGateways: true,
    });

    function trusting(
      stage: StageConfig,
      {
        issuers = FRONTDOOR.issuers,
        userIssuer,
      }: {
        readonly issuers?: readonly TrustedIssuer[];
        readonly userIssuer?: TrustedIssuer;
      },
      environment = ENVIRONMENT.name,
    ): StageConfig {
      return {
        ...stage,
        environments: [
          {
            ...ENVIRONMENT,
            name: environment,
            frontdoor: { ...FRONTDOOR, issuers },
            testing: userIssuer === undefined ? null : testing(userIssuer),
          },
        ],
      };
    }

    const WITH_POOL = trusting(STAGE, { userIssuer: TEST_USERS });

    it("accepts an environment that trusts test users", () => {
      expect(() => validateStages([WITH_POOL])).not.toThrow();
    });

    it("accepts an environment that trusts test users alone", () => {
      expect(() =>
        validateStages([
          trusting(STAGE, { issuers: [], userIssuer: TEST_USERS }),
        ]),
      ).not.toThrow();
    });

    it("holds a test user issuer to the rule every issuer is held to", () => {
      const http = { ...TEST_USERS, issuer: "http://example" };
      expect(() =>
        validateStages([trusting(STAGE, { userIssuer: http })]),
      ).toThrow(
        'platform-dev/sandbox test user issuer: the issuer "http://example" must be an https URL',
      );

      const noClient = { ...TEST_USERS, clientIds: [] };
      expect(() =>
        validateStages([trusting(STAGE, { userIssuer: noClient })]),
      ).toThrow(
        `platform-dev/sandbox test user issuer: the issuer ${TEST_USERS.issuer} names no app client`,
      );
    });

    it("refuses a test user pool in an environment's issuers, its own stage's or another's", () => {
      const asIssuer = { issuers: [...FRONTDOOR.issuers, TEST_USERS] };
      expect(() =>
        validateStages([
          {
            ...STAGE,
            environments: [
              ...WITH_POOL.environments,
              {
                ...ENVIRONMENT,
                name: "other",
                frontdoor: { ...FRONTDOOR, ...asIssuer },
              },
            ],
          },
        ]),
      ).toThrow(
        `platform-dev/other: the issuer ${TEST_USERS.issuer} is a test user pool, which an environment trusts only through its testing.userIssuer`,
      );
      expect(() =>
        validateStages([
          trusting(STAGE, asIssuer),
          trusting(OTHER_STAGE, { userIssuer: TEST_USERS }, "prod"),
        ]),
      ).toThrow(
        `platform-dev/sandbox: the issuer ${TEST_USERS.issuer} is a test user pool`,
      );
    });

    // A stage has one pool, in its shared account.
    it("refuses two test user pools in one stage", () => {
      const another = { ...TEST_USERS, issuer: `${TEST_USERS.issuer}2` };
      expect(() =>
        validateStages([
          {
            ...STAGE,
            environments: [
              ...WITH_POOL.environments,
              {
                ...ENVIRONMENT,
                name: "other",
                frontdoor: FRONTDOOR,
                testing: testing(another),
              },
            ],
          },
        ]),
      ).toThrow(
        "platform-dev/other: its test user issuer is not the one platform-dev's other environments name, and a stage has one test user pool",
      );
    });

    // So one stage's test users can never reach another's environments.
    it("refuses one test user pool in two stages", () => {
      expect(() =>
        validateStages([
          WITH_POOL,
          trusting(OTHER_STAGE, { userIssuer: TEST_USERS }, "prod"),
        ]),
      ).toThrow(
        `platform-prod: its test user issuer ${TEST_USERS.issuer} is platform-dev's too, and each stage's test user pool is its own`,
      );
    });

    it("needs an issuer when the environment doesn't trust test users", () => {
      expect(() => validateStages([trusting(STAGE, { issuers: [] })])).toThrow(
        "platform-dev/sandbox: the frontdoor needs at least one trusted issuer",
      );
    });
  });

  describe("domains", () => {
    function withDomains(
      domains: readonly HostedDomainConfig[],
      second: readonly HostedDomainConfig[] = [],
    ): StageConfig {
      return withEnvironment({
        domainAccounts: [
          { ...MAIN_DOMAIN_ACCOUNT, domains },
          {
            ...domainAccount("sandbox", "second", "100000000004"),
            domains: second,
          },
        ],
      });
    }

    it("accepts accounts with no domains", () => {
      expect(() => validateStages([withDomains([])])).not.toThrow();
    });

    it("refuses an invalid domain name", () => {
      expect(() => validateStages([withDomains([domain("Domain-A")])])).toThrow(
        'The platform-dev/sandbox domain name "Domain-A" must be',
      );
    });

    it("refuses a domain name used twice in an environment, even in two accounts", () => {
      expect(() =>
        validateStages([
          withDomains([domain("domain-a")], [domain("domain-a")]),
        ]),
      ).toThrow(
        "The platform-dev/sandbox domain name domain-a is used more than once",
      );
    });

    it("refuses a name a disabled domain holds, since it keeps its stack", () => {
      expect(() =>
        validateStages([
          withDomains(
            [domain("domain-a")],
            [{ ...domain("domain-a"), disabled: true }],
          ),
        ]),
      ).toThrow(
        "The platform-dev/sandbox domain name domain-a is used more than once",
      );
    });

    it("checks a disabled domain's name as any other", () => {
      expect(() =>
        validateStages([
          withDomains([{ ...domain("Domain-A"), disabled: true }]),
        ]),
      ).toThrow('The platform-dev/sandbox domain name "Domain-A" must be');
    });

    it("keeps the domain's execution role's name within IAM's limit, disabled or not", () => {
      const environment = "e".repeat(32);
      const fits = "d".repeat(64 - 32 - "domain---execution".length);

      const stage = (name: string): StageConfig =>
        withEnvironments([
          {
            ...ENVIRONMENT,
            name: environment,
            domainAccounts: [
              {
                ...MAIN_DOMAIN_ACCOUNT,
                domains: [{ ...domain(name), disabled: true }],
              },
            ],
          },
        ]);

      expect(() => validateStages([stage(fits)])).not.toThrow();
      expect(() => validateStages([stage(`${fits}d`)])).toThrow(
        `platform-dev/${environment} ${fits}d domain: its execution role's name domain-${environment}-${fits}d-execution is longer than IAM's 64 characters`,
      );
    });
  });

  describe("a stage's domains", () => {
    function withRepository(
      repository: Partial<RepositoryConfig>,
    ): StageConfig {
      return withDomainsIn(
        domain("domain-a", { ...REPOSITORY, ...repository }),
      );
    }

    // The domain hosted in two of the stage's accounts, as one domain may be.
    function withDomainsIn(
      first: HostedDomainConfig,
      second: HostedDomainConfig = first,
    ): StageConfig {
      return withEnvironments([
        {
          ...ENVIRONMENT,
          domainAccounts: [{ ...MAIN_DOMAIN_ACCOUNT, domains: [first] }],
        },
        {
          ...ENVIRONMENT,
          name: "other",
          domainAccounts: [
            {
              ...domainAccount("other", "main", "100000000005"),
              domains: [second],
            },
          ],
          frontdoor: { ...FRONTDOOR, account: "100000000006" },
        },
      ]);
    }

    it("accepts a domain with a repository, and one with none yet", () => {
      expect(() => validateStages([withRepository({})])).not.toThrow();
      expect(() =>
        validateStages([withDomainsIn(domain("domain-a"))]),
      ).not.toThrow();
    });

    it("accepts a domain hosted disabled in one place and enabled in another", () => {
      const domainA = domain("domain-a", REPOSITORY);
      expect(() =>
        validateStages([
          withDomainsIn(domainA, { ...domainA, disabled: true }),
        ]),
      ).not.toThrow();
    });

    // One upload goes through every environment, so one repository releases it everywhere.
    it("refuses one domain given two repositories in a stage, or a repository and none", () => {
      for (const other of [
        domain("domain-a", { ...REPOSITORY, id: "700000002" }),
        domain("domain-a"),
      ]) {
        expect(() =>
          validateStages([
            withDomainsIn(domain("domain-a", REPOSITORY), other),
          ]),
        ).toThrow(
          "platform-dev/other: the domain domain-a has a repository other than the one platform-dev gives it elsewhere, and one repository releases it everywhere",
        );
      }
    });

    // The other stage, hosting domains that repositories release.
    function otherStageWith(
      ...domains: readonly HostedDomainConfig[]
    ): StageConfig {
      return {
        ...OTHER_STAGE,
        environments: OTHER_STAGE.environments.map((environment) => ({
          ...environment,
          domainAccounts: environment.domainAccounts.map((account) => ({
            ...account,
            domains,
          })),
        })),
      };
    }

    it("accepts one repository for several of a stage's domains, and another for another stage's", () => {
      const other = { ...REPOSITORY, id: "700000002" };
      expect(() =>
        validateStages([
          withRepository({}),
          otherStageWith(domain("domain-a", other), domain("domain-b", other)),
        ]),
      ).not.toThrow();
    });

    // By its ID, whatever it is called, and whether or not the domain is disabled.
    it("refuses one repository in two stages", () => {
      const renamed = { ...REPOSITORY, name: "example-org/renamed" };
      for (const hosted of [
        domain("domain-b", renamed),
        { ...domain("domain-b", renamed), disabled: true as const },
      ]) {
        expect(() =>
          validateStages([withRepository({}), otherStageWith(hosted)]),
        ).toThrow(
          "platform-prod domain-b domain: its repository example-org/renamed, 700000001, is one of platform-dev's too, and a repository releases to one stage",
        );
      }
    });

    it.each(["example-org/domain-a", "a/b", "Example-Org/Domain.A_1"])(
      "accepts the repository %j",
      (name) => {
        expect(() => validateStages([withRepository({ name })])).not.toThrow();
      },
    );

    it.each([
      "",
      "domain-a",
      "example-org/",
      "/domain-a",
      "example-org/domain-a/extra",
      "example_org/domain-a",
      "https://github.com/example-org/domain-a",
      "example-org/domain a",
    ])("refuses the repository %j", (name) => {
      expect(() => validateStages([withRepository({ name })])).toThrow(
        `platform-dev domain-a domain: its repository ${JSON.stringify(name)} must be <owner>/<repository>`,
      );
    });

    // A token's claim holds the ID in digits, so anything else would never match one.
    it.each(["", "0", "0123", "12a", " 123", "1.5", "-1"])(
      "refuses the ID %j",
      (id) => {
        expect(() => validateStages([withRepository({ id })])).toThrow(
          `platform-dev domain-a domain: its repository's ID ${JSON.stringify(id)} must be digits`,
        );
        expect(() => validateStages([withRepository({ ownerId: id })])).toThrow(
          `platform-dev domain-a domain: its repository's owner's ID ${JSON.stringify(id)} must be digits`,
        );
      },
    );
  });

  describe("release", () => {
    const [, , PROD] = FIXTURE_STAGES;
    const [DEV, STAGING, LIVE] = PROD.environments;

    function withProdEnvironments(
      environments: readonly EnvironmentConfig[],
    ): StageConfig {
      return { ...PROD, environments };
    }

    it("accepts environments that promote one to the next from one that publishes", () => {
      expect(() => validateStages([PROD])).not.toThrow();
    });

    it("accepts a stage whose environments all publish", () => {
      expect(() =>
        validateStages([
          withProdEnvironments([
            DEV,
            { ...STAGING, release: "publish" },
            { ...LIVE, release: "publish" },
          ]),
        ]),
      ).not.toThrow();
    });

    it.each(["production", "", "platform-prod"])(
      "refuses a promotion from %j, which the stage doesn't have",
      (promoteFrom) => {
        expect(() =>
          validateStages([
            withProdEnvironments([
              DEV,
              { ...STAGING, release: { promoteFrom } },
              LIVE,
            ]),
          ]),
        ).toThrow(
          `platform-prod/staging: it promotes from ${JSON.stringify(promoteFrom)}, which must be another environment of platform-prod`,
        );
      },
    );

    it("refuses an environment that promotes from itself", () => {
      expect(() =>
        validateStages([
          withProdEnvironments([
            DEV,
            { ...STAGING, release: { promoteFrom: "staging" } },
            LIVE,
          ]),
        ]),
      ).toThrow(
        'platform-prod/staging: it promotes from "staging", which must be another environment of platform-prod',
      );
    });

    it("refuses promotions that never reach an environment that publishes", () => {
      expect(() =>
        validateStages([
          withProdEnvironments([
            { ...DEV, release: { promoteFrom: "prod" } },
            STAGING,
            LIVE,
          ]),
        ]),
      ).toThrow(
        "platform-prod/dev: its promotions never reach an environment that publishes",
      );
    });

    it("refuses a domain that isn't hosted where it would be promoted from, disabled or not", () => {
      const [main, second] = LIVE.domainAccounts;
      const live = (hosted: HostedDomainConfig): EnvironmentConfig => ({
        ...LIVE,
        domainAccounts: [main, { ...second, domains: [hosted] }],
      });
      const stage = (hosted: HostedDomainConfig): StageConfig =>
        withProdEnvironments([DEV, STAGING, live(hosted)]);

      expect(() => validateStages([stage(domain("domain-c"))])).toThrow(
        "platform-prod/prod: the domain domain-c is not hosted in staging, which it would be promoted from",
      );
      expect(() =>
        validateStages([stage({ ...domain("domain-c"), disabled: true })]),
      ).toThrow(
        "platform-prod/prod: the domain domain-c is not hosted in staging",
      );
    });
  });

  describe("accounts", () => {
    it.each(["12345678901", "1234567890123", "12345678901a", " 100000000001"])(
      "refuses the account ID %j",
      (sharedAccount) => {
        expect(() =>
          validateStages([
            { ...STAGE, shared: { ...STAGE.shared, account: sharedAccount } },
          ]),
        ).toThrow(
          /platform-dev shared account: .* is not a 12-digit account ID/,
        );
      },
    );

    it("refuses a malformed frontdoor account ID", () => {
      expect(() =>
        validateStages([withFrontdoor({ account: "10000000002" })]),
      ).toThrow(
        'platform-dev/sandbox frontdoor account: "10000000002" is not a 12-digit account ID',
      );
    });

    it("refuses a malformed domain account ID", () => {
      const domainAccounts = [domainAccount("sandbox", "main", "10000000003")];
      expect(() =>
        validateStages([withEnvironment({ domainAccounts })]),
      ).toThrow(
        'platform-dev/sandbox main domain account: "10000000003" is not a 12-digit account ID',
      );
    });

    it("refuses an account used twice in a stage", () => {
      expect(() =>
        validateStages([withFrontdoor({ account: "100000000001" })]),
      ).toThrow(
        "platform-dev/sandbox frontdoor account: account 100000000001 is already the platform-dev shared account",
      );
    });

    it("refuses the same account as two domain accounts", () => {
      const domainAccounts = [
        domainAccount("sandbox", "main", "100000000003"),
        domainAccount("sandbox", "second", "100000000003"),
      ];
      expect(() =>
        validateStages([withEnvironment({ domainAccounts })]),
      ).toThrow(
        "platform-dev/sandbox second domain account: account 100000000003 is already the platform-dev/sandbox main domain account",
      );
    });

    it("refuses an account used in two environments", () => {
      const second: EnvironmentConfig = {
        ...ENVIRONMENT,
        name: "other",
        frontdoor: { ...FRONTDOOR, account: "100000000004" },
        domainAccounts: [domainAccount("sandbox", "main", "100000000003")],
      };
      expect(() =>
        validateStages([{ ...STAGE, environments: [ENVIRONMENT, second] }]),
      ).toThrow(
        "platform-dev/other main domain account: account 100000000003 is already the platform-dev/sandbox main domain account",
      );
    });

    it("refuses an account shared between stages", () => {
      const other: StageConfig = {
        ...OTHER_STAGE,
        shared: {
          ...OTHER_STAGE.shared,
          account: ENVIRONMENT.frontdoor.account,
        },
      };
      expect(() => validateStages([STAGE, other])).toThrow(
        "platform-prod shared account: account 100000000002 is already the platform-dev/sandbox frontdoor account",
      );
    });
  });

  describe("networks", () => {
    function withZones(availabilityZones: readonly string[]): StageConfig {
      return withEnvironment({
        domainAccounts: [
          { ...MAIN_DOMAIN_ACCOUNT, network: { availabilityZones } },
        ],
      });
    }

    it.each([
      [["eu-west-2a", "eu-west-2b"]],
      [["eu-west-2c", "eu-west-2a", "eu-west-2b"]],
    ])("accepts the zones %j", (zones) => {
      expect(() => validateStages([withZones(zones)])).not.toThrow();
    });

    it.each([
      [["eu-west-2a"], "at least 2 availability zones"],
      [["eu-west-2a", "eu-west-2a"], "listed twice"],
      [
        ["eu-west-2a", "eu-west-1a"],
        '"eu-west-1a" is not an availability zone',
      ],
    ])("refuses the zones %j", (zones, message) => {
      expect(() => validateStages([withZones(zones)])).toThrow(
        `platform-dev/sandbox main domain account network: `,
      );
      expect(() => validateStages([withZones(zones)])).toThrow(message);
    });
  });

  describe("gateways", () => {
    function withGateways(
      gateways: DomainAccountConfig["gateways"],
    ): StageConfig {
      return withEnvironment({
        domainAccounts: [{ ...MAIN_DOMAIN_ACCOUNT, gateways }],
      });
    }

    it("accepts an account with no gateways", () => {
      expect(() => validateStages([withGateways([])])).not.toThrow();
    });

    it("refuses a gateway id used twice in an account", () => {
      expect(() => validateStages([withGateways([UDP, UDP])])).toThrow(
        "The platform-dev/sandbox main domain account gateway name udp is used more than once",
      );
    });

    it("refuses a gateway id that isn't a platform name", () => {
      expect(() =>
        validateStages([withGateways([{ ...UDP, id: "UDP" }])]),
      ).toThrow('gateway name "UDP" must be');
    });

    it("refuses a gateway whose function name would be too long", () => {
      const id = `g${"a".repeat(31)}`;
      const environment = `e${"b".repeat(31)}`;
      expect(() =>
        validateStages([
          {
            ...STAGE,
            environments: [
              {
                ...ENVIRONMENT,
                name: environment,
                domainAccounts: [
                  { ...MAIN_DOMAIN_ACCOUNT, gateways: [{ ...UDP, id }] },
                ],
              },
            ],
          },
        ]),
      ).toThrow(
        `platform-dev/${environment} main domain account ${id} gateway: The function name gateway-${environment}-${id}-mock, the gateway's mock's, is longer than Lambda's 64 characters.`,
      );
    });

    describe("schedules", () => {
      const withSchedule = (target: string, name = "rotate") =>
        withGateways([{ ...UDP, schedules: { [name]: { target } } }]);

      it("accepts a schedule whose target is https, at one of the gateway's hostnames", () => {
        const [host] = UDP.hostnames;
        expect(() =>
          validateStages([
            withSchedule(`https://${host}/thirdparty-access/v1`),
          ]),
        ).not.toThrow();
      });

      it("refuses a schedule name the gateway's configuration couldn't have", () => {
        const [host] = UDP.hostnames;
        expect(() =>
          validateStages([withSchedule(`https://${host}`, "rotate-key")]),
        ).toThrow(
          'udp gateway rotate-key schedule: The schedule name "rotate-key" must be',
        );
      });

      it.each([
        ["not a URL", "api.udp.example", "is not a URL"],
        ["http", `http://${UDP.hostnames[0]}`, "is not https"],
        [
          "at a host the gateway doesn't name",
          "https://elsewhere.example",
          "its target's host, elsewhere.example, is not in the gateway's hostnames",
        ],
      ])("refuses a target that is %s", (_label, target, message) => {
        expect(() => validateStages([withSchedule(target)])).toThrow(
          `udp gateway rotate schedule: its target`,
        );
        expect(() => validateStages([withSchedule(target)])).toThrow(message);
      });
    });

    it("refuses a gateway that names no hostname", () => {
      expect(() =>
        validateStages([withGateways([{ ...UDP, hostnames: [] }])]),
      ).toThrow("udp gateway: it names no hostname");
    });

    it.each([
      ["https://api.udp.example/v1", "is a URL"],
      ["api.udp.example:443", "has a port"],
      ["192.0.2.10", "is an IP address"],
    ])("refuses the hostname %j", (hostname, why) => {
      expect(() =>
        validateStages([withGateways([{ ...UDP, hostnames: [hostname] }])]),
      ).toThrow(
        `platform-dev/sandbox main domain account udp gateway: ${JSON.stringify(hostname)} is not a hostname: it ${why}`,
      );
    });

    it("refuses a wildcard, however narrow", () => {
      expect(() =>
        validateStages([
          withGateways([{ ...UDP, hostnames: ["*.regions.cdn.example.net"] }]),
        ]),
      ).toThrow("is a wildcard; list each name exactly");
    });

    it("accepts a gateway that creates its own secret", () => {
      expect(() =>
        validateStages([withGateways([OWN_SECRET_GATEWAY])]),
      ).not.toThrow();
    });

    it.each<[GatewayConfig["secret"], string]>([
      [
        "arn:aws:secretsmanager:eu-west-2:400000000001:secret:udp/flex/consumer",
        "without the characters Secrets Manager adds",
      ],
      [
        "arn:aws:secretsmanager:eu-west-1:400000000001:secret:udp/flex/consumer-AbCdEf",
        "in another region",
      ],
      [
        "arn:aws:secretsmanager:eu-west-2:400000000001:secret:udp/*",
        "with a wildcard",
      ],
    ])("refuses the secret ARN %j, %s", (arn) => {
      expect(() =>
        validateStages([withGateways([{ ...UDP, secret: arn }])]),
      ).toThrow(
        `udp gateway: ${JSON.stringify(arn)} is not a secret's full ARN in eu-west-2`,
      );
    });

    it.each([
      "arn:aws:iam::400000000001:role/*",
      "arn:aws:iam::400000000001:user/udp",
      "udp-flex-consumer",
    ])("refuses the role ARN %j", (arn) => {
      expect(() =>
        validateStages([withGateways([{ ...UDP, roleArns: [arn] }])]),
      ).toThrow(`udp gateway: ${JSON.stringify(arn)} is not a role's ARN`);
    });

    // The stage's own accounts, another environment's and another stage's.
    it.each([
      ["100000000001", "platform-dev shared account"],
      ["100000000002", "platform-dev/sandbox frontdoor account"],
      ["100000000003", "platform-dev/sandbox main domain account"],
      ["300000000001", "platform-prod shared account"],
      ["300000000002", "platform-prod/prod frontdoor account"],
      ["300000000003", "platform-prod/prod main domain account"],
    ])(
      "refuses an upstream's ARN in the platform's own account %s, in any field",
      (account, usedBy) => {
        const secret =
          `arn:aws:secretsmanager:eu-west-2:${account}:secret:udp/flex/consumer-AbCdEf` as const;
        const role = `arn:aws:iam::${account}:role/udp-flex-consumer`;
        const api = `arn:aws:execute-api:eu-west-2:${account}:a1b2c3d4e5`;
        for (const [field, arn, gateway] of [
          ["secret", secret, { ...UDP, secret }],
          ["roleArns", role, { ...UDP, roleArns: [...UDP.roleArns, role] }],
          [
            "privateApiArns",
            api,
            { ...PRIVATE_API_GATEWAY, privateApiArns: [api] },
          ],
        ] as const) {
          expect(() =>
            validateStages([withGateways([gateway]), OTHER_STAGE]),
          ).toThrow(
            `platform-dev/sandbox main domain account udp gateway: its ${field} names ${arn}, which is in the ${usedBy}, and an upstream is never in an account of the platform's`,
          );
        }
      },
    );

    it("refuses a role listed twice", () => {
      expect(() =>
        validateStages([
          withGateways([
            { ...UDP, roleArns: [...UDP.roleArns, ...UDP.roleArns] },
          ]),
        ]),
      ).toThrow("udp gateway: a role ARN is listed more than once");
    });

    it("accepts an isolated gateway that calls a private API as a role it names, at the API's own name", () => {
      expect(() =>
        validateStages([withGateways([PRIVATE_API_GATEWAY])]),
      ).not.toThrow();
    });

    it.each([
      [
        "arn:aws:execute-api:eu-west-2:400000000001:a1b2c3d4e5/dev/GET/v1",
        "with a stage and path",
      ],
      ["arn:aws:execute-api:eu-west-2:400000000001:*", "with a wildcard"],
      [
        "arn:aws:execute-api:eu-west-1:400000000001:a1b2c3d4e5",
        "in another region",
      ],
      ["a1b2c3d4e5", "by its ID alone"],
    ])("refuses the private API ARN %j, %s", (arn) => {
      expect(() =>
        validateStages([
          withGateways([{ ...PRIVATE_API_GATEWAY, privateApiArns: [arn] }]),
        ]),
      ).toThrow(
        `udp gateway: ${JSON.stringify(arn)} is not a private API's ARN in eu-west-2`,
      );
    });

    it("refuses a private API listed twice", () => {
      expect(() =>
        validateStages([
          withGateways([
            {
              ...PRIVATE_API_GATEWAY,
              privateApiArns: [
                ...PRIVATE_API_GATEWAY.privateApiArns,
                ...PRIVATE_API_GATEWAY.privateApiArns,
              ],
            },
          ]),
        ]),
      ).toThrow("udp gateway: a private API's ARN is listed more than once");
    });

    it("refuses a private API whose name the gateway couldn't resolve", () => {
      expect(() =>
        validateStages([
          withGateways([
            { ...PRIVATE_API_GATEWAY, hostnames: ["api.udp.example"] },
          ]),
        ]),
      ).toThrow(
        "udp gateway: it calls the private API a1b2c3d4e5, so its hostnames must list a1b2c3d4e5.execute-api.eu-west-2.amazonaws.com",
      );
    });

    it("finds a private API's name however its hostname is written", () => {
      expect(() =>
        validateStages([
          withGateways([
            {
              ...PRIVATE_API_GATEWAY,
              hostnames: ["A1B2C3D4E5.execute-api.eu-west-2.amazonaws.com."],
            },
          ]),
        ]),
      ).not.toThrow();
    });

    it("refuses a private API on a gateway that leaves through NAT, which never reaches the endpoint", () => {
      expect(() =>
        validateStages([
          withGateways([{ ...PRIVATE_API_GATEWAY, placement: "private" }]),
        ]),
      ).toThrow(
        "udp gateway: it calls a private API, which only an isolated gateway reaches",
      );
    });

    it("refuses a private API with no role to call it as, which the endpoint would refuse", () => {
      expect(() =>
        validateStages([
          withGateways([{ ...PRIVATE_API_GATEWAY, roleArns: [] }]),
        ]),
      ).toThrow(
        "udp gateway: it calls a private API, which is reached only as a role it names in roleArns",
      );
    });

    it.each(["private", "isolated"] as const)(
      "refuses a %s gateway naming an API Gateway hostname that is no private API of its own, which the endpoint answers for and refuses",
      (placement) => {
        const hostname = "z9y8x7w6v5.execute-api.eu-west-2.amazonaws.com";
        expect(() =>
          validateStages([
            withGateways([{ ...UDP, placement, hostnames: [hostname] }]),
          ]),
        ).toThrow(
          `udp gateway: ${JSON.stringify(hostname)} resolves to the network's execute-api endpoint, which reaches only the private APIs named in privateApiArns. A public API is called at its custom domain name`,
        );
      },
    );

    it("accepts an API Gateway hostname in another region, which the endpoint doesn't answer for", () => {
      expect(() =>
        validateStages([
          withGateways([
            {
              ...UDP,
              hostnames: ["z9y8x7w6v5.execute-api.eu-west-1.amazonaws.com"],
            },
          ]),
        ]),
      ).not.toThrow();
    });

    it("refuses an empty target, which would read as none", () => {
      expect(() =>
        validateStages([withGateways([{ ...UDP, target: "" }])]),
      ).toThrow("udp gateway: its target is empty; use null for none");
    });

    // Its function's name fits, and so does its role's, but its mock's role's doesn't.
    it("refuses a gateway whose role name would be too long", () => {
      const environment = `e${"b".repeat(9)}`;
      const id = `g${"a".repeat(31)}`;
      expect(() =>
        validateStages([
          {
            ...STAGE,
            environments: [
              {
                ...ENVIRONMENT,
                name: environment,
                domainAccounts: [
                  { ...MAIN_DOMAIN_ACCOUNT, gateways: [{ ...UDP, id }] },
                ],
              },
            ],
          },
        ]),
      ).toThrow("-mock-execution is longer than IAM's 64 characters.");
    });
  });
});
