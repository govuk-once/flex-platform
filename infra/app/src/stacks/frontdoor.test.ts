import { buildViewerRequestFunction } from "@repo/frontdoor-viewer-request/build";
import { cdkApp } from "@repo/infra-constructs";
import { Match, Template } from "aws-cdk-lib/assertions";
import { assert, describe, expect, it } from "vitest";

import {
  domain,
  FIXTURE_STAGES,
  synthesizedStage,
  TEST_USERS,
  UDP,
} from "../../test/helpers.ts";
import { buildApp } from "../build-app.ts";
import type {
  EnvironmentConfig,
  HostedDomainConfig,
  StageConfig,
} from "../config/types.ts";
import { selectTarget } from "../config/utils/select-target.ts";
import { trustedIssuers } from "../config/utils/trusted-issuers.ts";
import { inventory } from "../inventory.ts";
import { domainStackName } from "./domain.ts";
import {
  domainRoutes,
  FrontdoorStack,
  frontdoorStackName,
  mockGateways,
} from "./frontdoor.ts";
import {
  FrontdoorSealingKeysStack,
  frontdoorSealingKeysStackName,
} from "./frontdoor-sealing-keys.ts";

const PROD = FIXTURE_STAGES[2];
const [DEV] = PROD.environments;

// PROD, with one domain disabled in every environment that hosts it.
function disabling(name: string): StageConfig {
  return {
    ...PROD,
    environments: PROD.environments.map((environment) => ({
      ...environment,
      domainAccounts: environment.domainAccounts.map((domainAccount) => ({
        ...domainAccount,
        domains: domainAccount.domains.map((entry) =>
          entry.name === name ? { ...entry, disabled: true as const } : entry,
        ),
      })),
    })),
  };
}

describe("FrontdoorStack", () => {
  it("is one per environment, in its frontdoor account, in us-east-1", () => {
    const assembly = synthesizedStage(PROD);

    const names = PROD.environments.map(frontdoorStackName);
    const frontdoors = assembly.stacks.filter((stack) =>
      names.includes(stack.stackName),
    );
    expect(frontdoors).toHaveLength(names.length);
    for (const environment of PROD.environments) {
      const stack = assembly.getStackByName(frontdoorStackName(environment));
      expect(stack.environment).toMatchObject({
        account: environment.frontdoor.account,
        region: "us-east-1",
      });
      expect(stack.terminationProtection).toBe(true);
    }
  });

  it("builds the edge from the environment's config, reading nothing back from a deployment", () => {
    const template = Template.fromStack(
      new FrontdoorStack(cdkApp(), DEV, trustedIssuers(DEV)),
    );

    template.hasResourceProperties("AWS::CloudFront::Distribution", {
      DistributionConfig: Match.objectLike({
        Comment: `Flex front door, ${DEV.name}`,
      }),
    });
    template.hasResourceProperties("AWS::WAFv2::WebACL", {
      Name: `frontdoor-${DEV.name}-web-acl`,
    });
    template.hasResourceProperties("AWS::Logs::LogGroup", {
      LogGroupName: `aws-waf-logs-frontdoor-${DEV.name}-web-acl`,
      RetentionInDays: 365,
    });
    template.hasResourceProperties("AWS::Logs::LogGroup", {
      LogGroupName: `/aws/cloudfront/function/frontdoor-${DEV.name}-viewer-request`,
      RetentionInDays: 365,
    });
    // The default origin, and no other.
    template.resourceCountIs("AWS::S3::Bucket", 1);
    template.resourceCountIs("AWS::Logs::Delivery", 1);
    template.hasResourceProperties("AWS::Lambda::Function", {
      FunctionName: `frontdoor-${DEV.name}-origin-request`,
      LoggingConfig: {
        LogGroup: `/flex/frontdoor/${DEV.name}/origin-request`,
      },
    });
    template.hasResourceProperties("AWS::IAM::Role", {
      RoleName: `frontdoor-${DEV.name}-edge`,
    });

    // One parameter is CDK's bootstrap check, and the other the one value AWS generates in
    // another region, read from SSM when the stack deploys: neither is read at synth. The one
    // output is the name CloudFront gives the distribution, which nothing can derive.
    const { Parameters, Outputs } = template.toJSON() as {
      Parameters?: Record<string, unknown>;
      Outputs?: Record<string, unknown>;
    };
    expect(
      Object.keys(Parameters ?? {}).map((name) =>
        name.startsWith("SsmParameterValue") ? "SsmParameterValue" : name,
      ),
    ).toEqual(["SsmParameterValue", "BootstrapVersion"]);
    expect(Object.keys(Outputs ?? {})).toEqual(["DistributionDomainName"]);
  });

  // The two stacks share nothing but names each derives from config. So the role the edge runs
  // as must be the one the sealing keys' stack admits, and what it is granted must be what that
  // stack creates.
  it("lets the edge unseal: its role reads the table and decrypts with the KMS key the sealing keys' stack makes, which admit that role", () => {
    const frontdoor = Template.fromStack(
      new FrontdoorStack(cdkApp(), DEV, trustedIssuers(DEV)),
    );
    const sealingKeys = Template.fromStack(
      new FrontdoorSealingKeysStack(cdkApp(), DEV),
    );
    const { account } = DEV.frontdoor;
    const edgeRole = `arn:aws:iam::${account}:role/frontdoor-${DEV.name}-edge`;
    const table = `frontdoor-${DEV.name}-sealing-private-keys`;
    const alias = `alias/frontdoor-${DEV.name}-sealing`;

    frontdoor.hasResourceProperties("AWS::IAM::Role", {
      RoleName: `frontdoor-${DEV.name}-edge`,
      Policies: [
        {
          PolicyDocument: {
            Statement: Match.arrayWith([
              {
                Action: "dynamodb:Scan",
                Effect: "Allow",
                Resource: Match.arrayWith([
                  `arn:aws:dynamodb:eu-west-2:${account}:table/${table}`,
                ]),
              },
              {
                Action: "kms:Decrypt",
                Effect: "Allow",
                Resource: `arn:aws:kms:eu-west-2:${account}:key/*`,
                Condition: {
                  "ForAnyValue:StringEquals": { "kms:ResourceAliases": alias },
                  StringEquals: {
                    "kms:EncryptionContext:purpose": "flex-sealing",
                  },
                },
              },
            ]),
          },
        },
      ],
    });
    sealingKeys.hasResourceProperties("AWS::KMS::Alias", { AliasName: alias });
    sealingKeys.hasResourceProperties("AWS::KMS::Key", {
      KeyPolicy: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Sid: "DenyDecryptToAllButItsReaders",
            Condition: { ArnNotLike: { "aws:PrincipalArn": [edgeRole] } },
          }),
        ]),
      },
    });
    sealingKeys.hasResourceProperties("AWS::DynamoDB::Table", {
      TableName: table,
      ResourcePolicy: {
        PolicyDocument: {
          Statement: Match.arrayWith([
            Match.objectLike({
              Sid: "AllowItsReadersToScan",
              Condition: { ArnLike: { "aws:PrincipalArn": [edgeRole] } },
            }),
          ]),
        },
      },
    });
  });

  it("forwards a sealed value's header to Lambda@Edge, and keeps it and the unsealed value's out of the web ACL's logs", () => {
    const template = Template.fromStack(
      new FrontdoorStack(cdkApp(), DEV, trustedIssuers(DEV)),
    );

    template.hasResourceProperties("AWS::CloudFront::OriginRequestPolicy", {
      OriginRequestPolicyConfig: {
        HeadersConfig: {
          Headers: Match.arrayWith(["x-flex-sealed", "x-flex-unsealed"]),
        },
      },
    });
    template.hasResourceProperties("AWS::WAFv2::LoggingConfiguration", {
      RedactedFields: Match.arrayWith([
        { SingleHeader: { Name: "x-flex-sealed" } },
        { SingleHeader: { Name: "x-flex-unsealed" } },
      ]),
    });
  });

  // No cross-stack reference: the sealing keys' stack is in another region, and an export would
  // tie the two together.
  it("reads the JWKS function's host from SSM in its own region, as the origin of the key set's path alone", () => {
    const template = Template.fromStack(
      new FrontdoorStack(cdkApp(), DEV, trustedIssuers(DEV)),
    );
    const { Parameters } = template.toJSON() as {
      Parameters: Record<string, { Type: string; Default?: string }>;
    };
    const [name, ...others] = Object.keys(Parameters).filter(
      (key) => key !== "BootstrapVersion",
    );
    assert(name !== undefined);

    expect(others).toEqual([]);
    expect(Parameters[name]).toEqual({
      Type: "AWS::SSM::Parameter::Value<String>",
      Default: "/flex/cross-region/frontdoor/jwks-origin-host",
    });
    template.hasResourceProperties("AWS::CloudFront::Distribution", {
      DistributionConfig: Match.objectLike({
        Origins: [
          Match.objectLike({ Id: "default" }),
          Match.objectLike({ Id: "jwks", DomainName: { Ref: name } }),
        ],
        DefaultCacheBehavior: Match.objectLike({ TargetOriginId: "default" }),
        CacheBehaviors: [
          Match.objectLike({
            PathPattern: "/.well-known/jwks.json",
            TargetOriginId: "jwks",
          }),
        ],
      }),
    });
  });

  // The other way: the JWKS invalidation function is in the sealing keys' stack, which deploys
  // first, so it reads the ID when it runs, and no stack depends on this one for it.
  it("writes the distribution's ID to eu-west-2 for the JWKS invalidation function, once its role may invalidate", () => {
    const template = Template.fromStack(
      new FrontdoorStack(cdkApp(), DEV, trustedIssuers(DEV)),
    );
    const [distributionId] = Object.keys(
      template.findResources("AWS::CloudFront::Distribution"),
    );
    const [policyId] = Object.keys(
      template.findResources("AWS::IAM::Policy", {
        Properties: {
          PolicyName: `frontdoor-${DEV.name}-jwks-invalidation`,
          Roles: [`frontdoor-${DEV.name}-jwks-invalidation`],
        },
      }),
    );
    assert(distributionId !== undefined);
    assert(policyId !== undefined);

    const writers = Object.values(
      template.findResources("Custom::CrossRegionParameter"),
    );
    expect(writers).toHaveLength(1);
    const [writer] = writers;
    const create = JSON.stringify(
      (writer?.Properties as { Create: unknown }).Create,
    );
    expect(create).toContain("/flex/cross-region/frontdoor/distribution-id");
    expect(create).toContain("eu-west-2");
    expect(create).toContain(distributionId);
    expect(writer?.DependsOn).toContain(policyId);
    template.hasResourceProperties("AWS::Logs::LogGroup", {
      LogGroupName: `/flex/frontdoor/${DEV.name}/distribution-id-writer`,
    });
  });

  it("deploys after the sealing keys' stack, which writes that host", () => {
    const stacks = inventory(synthesizedStage(PROD));

    for (const environment of PROD.environments) {
      expect(
        stacks.find(({ name }) => name === frontdoorStackName(environment))
          ?.dependencies,
      ).toContain(frontdoorSealingKeysStackName(environment));
    }
  });

  // The CloudFront Function's code holds its issuers, as Lambda@Edge's bundle does.
  it("trusts test users only in an environment that names a test user issuer", () => {
    const assembly = synthesizedStage(PROD);
    const functionCode = (environment: string) =>
      JSON.stringify(
        Template.fromJSON(
          assembly.getStackByName(`frontdoor-${environment}`)
            .template as Record<string, unknown>,
        ).findResources("AWS::CloudFront::Function"),
      );

    expect(
      PROD.environments.map((e) => [e.name, e.testing?.userIssuer ?? null]),
    ).toEqual([
      ["dev", TEST_USERS],
      ["staging", null],
      ["prod", null],
    ]);
    expect(functionCode("dev")).toContain(TEST_USERS.issuer);
    expect(functionCode("staging")).not.toContain(TEST_USERS.issuer);
    expect(functionCode("prod")).not.toContain(TEST_USERS.issuer);
  });

  it("lets test users choose mock gateways only where the environment has them", () => {
    const assembly = synthesizedStage(PROD);
    const template = (environment: string) =>
      Template.fromJSON(
        assembly.getStackByName(`frontdoor-${environment}`).template as Record<
          string,
          unknown
        >,
      );
    // The build folds the setting into the code, so the code is compared with a build of each.
    const viewerCode = (environment: string) =>
      Object.values(
        template(environment).findResources("AWS::CloudFront::Function"),
      ).map(
        (resource) =>
          (resource as { Properties: { FunctionCode: string } }).Properties
            .FunctionCode,
      );
    const built = (environment: EnvironmentConfig, allowed: boolean) =>
      buildViewerRequestFunction({
        issuers: trustedIssuers(environment),
        mockGateways: allowed,
      });
    const [dev, staging, prod] = PROD.environments;

    expect(PROD.environments.map(mockGateways)).toEqual([
      { issuer: TEST_USERS.issuer, gatewayIds: ["udp"] },
      null,
      null,
    ]);
    expect(built(dev, true)).not.toBe(built(dev, false));
    expect(viewerCode("dev")).toEqual([built(dev, true)]);
    expect(viewerCode("staging")).toEqual([built(staging, false)]);
    expect(viewerCode("prod")).toEqual([built(prod, false)]);
  });

  it("lists each gateway once, sorted, whichever accounts run it", () => {
    const [devEnvironment] = PROD.environments;
    const [main] = devEnvironment.domainAccounts;
    const dvla = { ...UDP, id: "dvla" };

    expect(
      mockGateways({
        ...devEnvironment,
        domainAccounts: [
          { ...main, gateways: [UDP, dvla] },
          { ...main, name: "second", gateways: [UDP] },
        ],
      })?.gatewayIds,
    ).toEqual(["dvla", "udp"]);
  });

  it("routes each domain the environment hosts to its host, whichever account and order config lists it in", () => {
    const [, , prodEnvironment] = PROD.environments;
    const [main, second] = prodEnvironment.domainAccounts;
    const routes = domainRoutes({
      ...prodEnvironment,
      domainAccounts: [
        { ...main, domains: [domain("domain-b")] },
        { ...second, domains: [domain("domain-a")] },
      ],
    });

    expect(routes).toEqual({
      "domain-a": `domain-a.${second.zone.name}`,
      "domain-b": `domain-b.${main.zone.name}`,
    });
    expect(Object.keys(routes)).toEqual(["domain-a", "domain-b"]);
  });

  it("routes nothing to a disabled domain, and nothing at all when every domain is", () => {
    const [, , prodEnvironment] = PROD.environments;
    const [main] = prodEnvironment.domainAccounts;
    const routesWith = (domains: readonly HostedDomainConfig[]) =>
      domainRoutes({
        ...prodEnvironment,
        domainAccounts: [{ ...main, domains }],
      });
    const routes = {
      "domain-a": `domain-a.${main.zone.name}`,
      "domain-b": `domain-b.${main.zone.name}`,
    };

    const [a, b] = [domain("domain-a"), domain("domain-b")];

    expect(routesWith([a, b])).toEqual(routes);
    expect(routesWith([a, { ...b, disabled: true }])).toEqual({
      "domain-a": routes["domain-a"],
    });
    expect(
      routesWith([
        { ...a, disabled: true },
        { ...b, disabled: true },
      ]),
    ).toEqual({});
  });

  it("keeps a disabled domain's stack and its dependency, unchanged, so enabling it again recreates nothing", () => {
    const synth = (stage: StageConfig) => {
      const app = cdkApp();
      buildApp(app, stage, selectTarget(stage, "staging"));
      return app.synth();
    };
    const [, staging] = PROD.environments;
    const name = domainStackName(staging, "domain-b");
    const before = synth(PROD);
    const after = synth(disabling("domain-b"));

    expect(after.getStackByName(name).template).toEqual(
      before.getStackByName(name).template,
    );
    expect(
      after
        .getStackByName(frontdoorStackName(staging))
        .dependencies.map(({ id }) => id),
    ).toContain(name);
  });

  it("names its stack from the environment alone, so stages compare directly", () => {
    expect(frontdoorStackName(DEV)).toBe("frontdoor-dev");
  });
});
