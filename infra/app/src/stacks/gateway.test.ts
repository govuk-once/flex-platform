import { cdkApp } from "@repo/infra-constructs";
import { Match, Template } from "aws-cdk-lib/assertions";
import { assert, describe, expect, it } from "vitest";

import {
  FIXTURE_STAGES,
  OWN_SECRET_GATEWAY,
  synthesizedStage,
  UDP,
} from "../../test/helpers.ts";
import type { EnvironmentConfig, GatewayConfig } from "../config/types.ts";
import { gatewayBundles, type ScheduleBundle } from "../gateway-bundle.ts";
import { GatewayStack, gatewayStackName } from "./gateway.ts";
import { networkStackName } from "./network.ts";

const PROD = FIXTURE_STAGES[2];
// dev has test users and mock gateways; staging has neither.
const [DEV, STAGING] = PROD.environments;
const [MAIN] = DEV.domainAccounts;

function build(
  gateway: GatewayConfig = UDP,
  schedules: readonly ScheduleBundle[] = [],
  environment: EnvironmentConfig = DEV,
) {
  const [domainAccount] = environment.domainAccounts;
  assert(domainAccount);
  const stack = new GatewayStack(cdkApp(), {
    environment,
    domainAccount,
    gateway,
    bundles: gatewayBundles("udp"),
    schedules,
  });
  return { stack };
}

// A schedule as codegen writes it in the manifest. The gateway's own bundle stands in for its
// bundle, which only has to exist.
function schedule(fields: Partial<ScheduleBundle> = {}): ScheduleBundle {
  return {
    name: "rotate",
    description: "Changes the upstream password and API key",
    schedule: "cron(0 3 * * ? *)",
    timeoutSeconds: 60,
    secret: "read-write",
    daily: true,
    bundle: gatewayBundles("udp").gateway,
    ...fields,
  };
}

const SCHEDULED: GatewayConfig = {
  ...OWN_SECRET_GATEWAY,
  schedules: { rotate: { target: "https://api.udp.example/thirdparty" } },
};

type FunctionResource = {
  Properties: {
    Code: { S3Key: unknown };
    Environment: { Variables: Record<string, unknown> };
  };
};

// A function in the stack, by its name.
function namedFunction(template: Template, name: string): FunctionResource {
  const [fn] = Object.values(
    template.findResources("AWS::Lambda::Function", {
      Properties: { FunctionName: name },
    }),
  ) as FunctionResource[];
  assert(fn, `No function named ${name}`);
  return fn;
}

// The value of the SSM parameter a CloudFormation parameter reads, by the parameter's name.
function ssmParameter(template: Template, name: string): string {
  const parameters = template.toJSON().Parameters as Record<
    string,
    { Default?: string }
  >;
  const found = Object.entries(parameters).find(
    ([, { Default }]) => Default === name,
  );
  if (found === undefined) throw new Error(`No parameter reads ${name}`);
  return found[0];
}

describe("GatewayStack", () => {
  it("is one per gateway in each domain account, in its account and eu-west-2, protected from deletion, deployed after its network", () => {
    const assembly = synthesizedStage(PROD);

    for (const environment of PROD.environments) {
      for (const domainAccount of environment.domainAccounts) {
        for (const gateway of domainAccount.gateways) {
          const stack = assembly.getStackByName(
            gatewayStackName(environment, domainAccount, gateway),
          );
          expect(stack.environment).toMatchObject({
            account: domainAccount.account,
            region: "eu-west-2",
          });
          expect(stack.terminationProtection).toBe(true);
          expect(stack.dependencies.map(({ id }) => id)).toContain(
            networkStackName(environment, domainAccount),
          );
        }
      }
    }
  });

  it("names its function as the client invokes it, and the stack after the account it's in", () => {
    const { stack } = build();
    const template = Template.fromStack(stack);
    expect(stack.stackName).toBe("gateway-dev-main-udp");
    template.hasResourceProperties("AWS::Lambda::Function", {
      FunctionName: "gateway-dev-udp",
    });
    template.hasResourceProperties("AWS::Lambda::Alias", { Name: "live" });
  });

  it("runs in its placement's subnets and security group", () => {
    const template = Template.fromStack(build().stack);
    template.hasResourceProperties("AWS::Lambda::Function", {
      VpcConfig: {
        SubnetIds: {
          Ref: ssmParameter(template, "/flex/network/dev/private-subnet-ids"),
        },
        SecurityGroupIds: [
          {
            Ref: ssmParameter(
              template,
              "/flex/network/dev/security-group/private-gateway",
            ),
          },
        ],
      },
    });

    const isolated = Template.fromStack(
      build({ ...UDP, placement: "isolated" }).stack,
    );
    isolated.hasResourceProperties("AWS::Lambda::Function", {
      VpcConfig: {
        SubnetIds: {
          Ref: ssmParameter(isolated, "/flex/network/dev/isolated-subnet-ids"),
        },
        SecurityGroupIds: [
          {
            Ref: ssmParameter(
              isolated,
              "/flex/network/dev/security-group/isolated-gateway",
            ),
          },
        ],
      },
    });
  });

  it("reads an upstream's secret, with its key, and assumes the upstream's role, only through the endpoints", () => {
    const template = Template.fromStack(build().stack);

    template.hasResourceProperties("AWS::Lambda::Function", {
      Environment: {
        Variables: { FLEX_UPSTREAM_SECRET_ARN: UDP.secret },
      },
    });
    template.resourceCountIs("AWS::SecretsManager::Secret", 0);
    template.hasResourceProperties("AWS::IAM::Role", {
      RoleName: "gateway-dev-udp-execution",
      Policies: [
        {
          PolicyDocument: {
            Statement: Match.arrayWith([
              {
                Effect: "Allow",
                Action: "secretsmanager:GetSecretValue",
                Resource: UDP.secret,
              },
              {
                Effect: "Deny",
                Action: ["secretsmanager:GetSecretValue", "sts:AssumeRole"],
                Resource: "*",
                Condition: {
                  StringNotEquals: {
                    "aws:SourceVpce": [
                      {
                        Ref: ssmParameter(
                          template,
                          "/flex/network/dev/endpoint/secretsmanager",
                        ),
                      },
                      {
                        Ref: ssmParameter(
                          template,
                          "/flex/network/dev/endpoint/sts",
                        ),
                      },
                    ],
                  },
                },
              },
              Match.objectLike({
                Action: "kms:Decrypt",
                Resource: "arn:aws:kms:eu-west-2:200000000001:key/*",
              }),
              {
                Effect: "Allow",
                Action: "sts:AssumeRole",
                Resource: UDP.roleArns[0],
              },
            ]),
          },
        },
      ],
    });
  });

  it("creates a secret of its own, which its role alone may read, through the endpoint alone, when config says to", () => {
    const template = Template.fromStack(build(OWN_SECRET_GATEWAY).stack);

    template.hasResourceProperties("AWS::SecretsManager::Secret", {
      Name: "gateway-dev-udp",
    });
    template.hasResourceProperties("AWS::Lambda::Function", {
      Environment: {
        Variables: {
          FLEX_UPSTREAM_SECRET_ARN: { Ref: Match.stringLikeRegexp("^Secret") },
          FLEX_UPSTREAM_TARGET: OWN_SECRET_GATEWAY.target,
        },
      },
    });
    template.hasResourceProperties("AWS::IAM::Role", {
      Policies: [
        {
          PolicyDocument: {
            Statement: Match.arrayWith([
              {
                Effect: "Allow",
                Action: "secretsmanager:GetSecretValue",
                Resource: `arn:aws:secretsmanager:eu-west-2:${MAIN.account}:secret:gateway-dev-udp-??????`,
              },
            ]),
          },
        },
      ],
    });
    template.hasResourceProperties("AWS::SecretsManager::ResourcePolicy", {
      ResourcePolicy: {
        Statement: [
          Match.objectLike({
            Effect: "Deny",
            Condition: {
              StringNotEquals: {
                "aws:PrincipalArn": [
                  `arn:aws:iam::${MAIN.account}:role/gateway-dev-udp-execution`,
                ],
              },
            },
          }),
          Match.objectLike({
            Effect: "Deny",
            Condition: {
              StringNotEquals: {
                "aws:SourceVpce": {
                  Ref: ssmParameter(
                    template,
                    "/flex/network/dev/endpoint/secretsmanager",
                  ),
                },
              },
            },
          }),
        ],
      },
    });
  });

  it("sets no target where the driver takes it from the secret", () => {
    const template = Template.fromStack(build().stack);
    const fn = namedFunction(template, "gateway-dev-udp");
    expect(Object.keys(fn.Properties.Environment.Variables).sort()).toEqual([
      "FLEX_CALLER_TOKEN_AUDIENCE",
      "FLEX_CALLER_TOKEN_KEYS_ENDPOINT",
      "FLEX_CALLER_TOKEN_KEYS_TABLE",
      "FLEX_ENVIRONMENT",
      "FLEX_UPSTREAM_SECRET_ARN",
    ]);
  });

  it("names its environment, which its lines are written under", () => {
    const template = Template.fromStack(build().stack);
    template.hasResourceProperties("AWS::Lambda::Function", {
      Environment: { Variables: { FLEX_ENVIRONMENT: "dev" } },
    });
  });

  it("verifies the caller token with the edge's public keys, scanned through its network's endpoint, for its environment's audience", () => {
    const template = Template.fromStack(build().stack);
    const table = `arn:aws:dynamodb:eu-west-2:${DEV.frontdoor.account}:table/frontdoor-dev-caller-token-public-keys`;
    template.hasResourceProperties("AWS::Lambda::Function", {
      Environment: {
        Variables: {
          FLEX_CALLER_TOKEN_KEYS_TABLE: table,
          FLEX_CALLER_TOKEN_KEYS_ENDPOINT: {
            Ref: Match.stringLikeRegexp(
              "^SsmParameterValueflexnetworkdevendpointaddressdynamodb",
            ),
          },
          FLEX_CALLER_TOKEN_AUDIENCE: "flex:dev:gateways",
        },
      },
    });
    template.hasParameter("*", {
      Type: "AWS::SSM::Parameter::Value<String>",
      Default: "/flex/network/dev/endpoint-address/dynamodb",
    });
    template.hasResourceProperties("AWS::IAM::Role", {
      Policies: [
        {
          PolicyDocument: {
            Statement: Match.arrayWith([
              { Effect: "Allow", Action: "dynamodb:Scan", Resource: table },
            ]),
          },
        },
      ],
    });
  });

  describe("its schedules", () => {
    it("runs each schedule in the gateway's placement, with its own target and the secret, and nothing else of the gateway's", () => {
      const template = Template.fromStack(build(SCHEDULED, [schedule()]).stack);

      template.hasResourceProperties("AWS::Lambda::Function", {
        FunctionName: "gateway-schedule-dev-udp-rotate",
        Timeout: 60,
        ReservedConcurrentExecutions: 1,
        Environment: {
          Variables: {
            FLEX_ENVIRONMENT: "dev",
            FLEX_SCHEDULE_TARGET: "https://api.udp.example/thirdparty",
            FLEX_UPSTREAM_SECRET_ARN: {
              Ref: Match.stringLikeRegexp("^Secret"),
            },
          },
        },
        VpcConfig: {
          SubnetIds: {
            Ref: ssmParameter(template, "/flex/network/dev/private-subnet-ids"),
          },
          SecurityGroupIds: [
            {
              Ref: ssmParameter(
                template,
                "/flex/network/dev/security-group/private-gateway",
              ),
            },
          ],
        },
      });
      template.hasResourceProperties("AWS::Scheduler::Schedule", {
        Name: "gateway-schedule-dev-udp-rotate",
        ScheduleExpression: "cron(0 3 * * ? *)",
      });
      template.resourceCountIs("AWS::Events::Rule", 0);
    });

    it("lets a read-write schedule's role read and write the gateway's secret, through the endpoint alone, and the secret admit it", () => {
      const template = Template.fromStack(build(SCHEDULED, [schedule()]).stack);
      const secret = `arn:aws:secretsmanager:eu-west-2:${MAIN.account}:secret:gateway-dev-udp-??????`;

      template.hasResourceProperties("AWS::IAM::Role", {
        RoleName: "gateway-schedule-dev-udp-rotate-execution",
        Policies: [
          {
            PolicyDocument: {
              Statement: Match.arrayWith([
                {
                  Effect: "Allow",
                  Action: [
                    "secretsmanager:GetSecretValue",
                    "secretsmanager:PutSecretValue",
                  ],
                  Resource: secret,
                },
              ]),
            },
          },
        ],
      });
      template.hasResourceProperties("AWS::SecretsManager::ResourcePolicy", {
        ResourcePolicy: {
          Statement: Match.arrayWith([
            Match.objectLike({
              Condition: {
                StringNotEquals: {
                  "aws:PrincipalArn": [
                    `arn:aws:iam::${MAIN.account}:role/gateway-dev-udp-execution`,
                    `arn:aws:iam::${MAIN.account}:role/gateway-schedule-dev-udp-rotate-execution`,
                  ],
                },
              },
            }),
          ]),
        },
      });
    });

    it("gives a schedule without access no secret, and leaves its role out of the secret's readers", () => {
      const template = Template.fromStack(
        build(SCHEDULED, [schedule({ secret: "none" })]).stack,
      );

      template.hasResourceProperties("AWS::Lambda::Function", {
        FunctionName: "gateway-schedule-dev-udp-rotate",
        Environment: {
          Variables: {
            FLEX_ENVIRONMENT: "dev",
            FLEX_SCHEDULE_TARGET: "https://api.udp.example/thirdparty",
          },
        },
      });
      template.hasResourceProperties("AWS::SecretsManager::ResourcePolicy", {
        ResourcePolicy: {
          Statement: Match.arrayWith([
            Match.objectLike({
              Condition: {
                StringNotEquals: {
                  "aws:PrincipalArn": [
                    `arn:aws:iam::${MAIN.account}:role/gateway-dev-udp-execution`,
                  ],
                },
              },
            }),
          ]),
        },
      });
    });

    it("alarms on a missed run only for a schedule that runs every day", () => {
      const daily = Template.fromStack(build(SCHEDULED, [schedule()]).stack);
      daily.resourceCountIs("AWS::CloudWatch::Alarm", 2);

      const weekly = Template.fromStack(
        build(SCHEDULED, [
          schedule({ schedule: "cron(0 3 ? * 2 *)", daily: false }),
        ]).stack,
      );
      weekly.resourceCountIs("AWS::CloudWatch::Alarm", 1);
      weekly.hasResourceProperties("AWS::CloudWatch::Alarm", {
        AlarmName: "gateway-schedule-dev-udp-rotate-failed",
      });
    });

    it("refuses a schedule with no entry in config, and an entry for a schedule the gateway doesn't declare", () => {
      expect(() => build(OWN_SECRET_GATEWAY, [schedule()])).toThrow(
        "The udp gateway's schedule rotate has no entry in config, to give its target.",
      );
      expect(() => build(SCHEDULED, [])).toThrow(
        "The udp gateway's config has a schedule, rotate, that its configuration doesn't declare.",
      );
    });

    it("refuses a schedule that would write an upstream's secret", () => {
      const upstream: GatewayConfig = {
        ...UDP,
        schedules: { rotate: { target: "https://api.udp.example" } },
      };
      expect(() => build(upstream, [schedule()])).toThrow(
        "The udp gateway's schedule rotate may write its secret, which only a secret the gateway's stack creates allows.",
      );
      expect(() =>
        build(upstream, [schedule({ secret: "read" })]),
      ).not.toThrow();
    });
  });

  describe("its mock", () => {
    it("runs the mock's bundle beside the gateway, invoked through its own live alias", () => {
      const template = Template.fromStack(build().stack);

      template.hasResourceProperties("AWS::Lambda::Function", {
        FunctionName: "gateway-dev-udp-mock",
        Handler: "bundle.handler",
        Role: {
          "Fn::GetAtt": [Match.stringLikeRegexp("^MockRole"), "Arn"],
        },
        LoggingConfig: {
          LogGroup: { Ref: Match.stringLikeRegexp("^MockLogsLogGroup") },
        },
      });
      template.hasResourceProperties("AWS::Logs::LogGroup", {
        LogGroupName: "/flex/gateway/dev/udp/mock",
      });
      template.hasResourceProperties("AWS::IAM::Role", {
        RoleName: "gateway-dev-udp-mock-execution",
      });
      template.hasResourceProperties("AWS::Lambda::Alias", {
        Name: "live",
        FunctionName: { Ref: Match.stringLikeRegexp("^MockFunction") },
      });
    });

    it("deploys code of its own, not the gateway's", () => {
      const template = Template.fromStack(build().stack);
      const gateway = namedFunction(template, "gateway-dev-udp");
      const mock = namedFunction(template, "gateway-dev-udp-mock");

      expect(mock.Properties.Code.S3Key).toEqual(expect.any(String));
      expect(mock.Properties.Code.S3Key).not.toEqual(
        gateway.Properties.Code.S3Key,
      );
    });

    it("runs isolated, whatever the gateway's placement", () => {
      // UDP's own placement is private.
      const template = Template.fromStack(build().stack);
      template.hasResourceProperties("AWS::Lambda::Function", {
        FunctionName: "gateway-dev-udp-mock",
        VpcConfig: {
          SubnetIds: {
            Ref: ssmParameter(
              template,
              "/flex/network/dev/isolated-subnet-ids",
            ),
          },
          SecurityGroupIds: [
            {
              Ref: ssmParameter(
                template,
                "/flex/network/dev/security-group/isolated-gateway",
              ),
            },
          ],
        },
      });
    });

    it("is given what verifies the caller token, and no secret or upstream", () => {
      const template = Template.fromStack(build().stack);
      const mock = namedFunction(template, "gateway-dev-udp-mock");
      expect(Object.keys(mock.Properties.Environment.Variables).sort()).toEqual(
        [
          "FLEX_CALLER_TOKEN_AUDIENCE",
          "FLEX_CALLER_TOKEN_KEYS_ENDPOINT",
          "FLEX_CALLER_TOKEN_KEYS_TABLE",
          "FLEX_ENVIRONMENT",
        ],
      );

      const [role] = Object.values(
        template.findResources("AWS::IAM::Role", {
          Properties: { RoleName: "gateway-dev-udp-mock-execution" },
        }),
      ) as {
        Properties: {
          Policies: { PolicyDocument: { Statement: { Action: unknown }[] } }[];
        };
      }[];
      assert(role);
      const actions = role.Properties.Policies.flatMap(
        ({ PolicyDocument }) => PolicyDocument.Statement,
      ).flatMap(({ Action }) => Action);
      expect(actions).toContain("dynamodb:Scan");
      expect(
        actions.filter(
          (action) =>
            typeof action === "string" &&
            /^(secretsmanager|sts|kms:Decrypt|execute-api)/.test(action),
        ),
      ).toEqual([]);
    });

    it("isn't in the stack where the environment has no mock gateways", () => {
      expect(STAGING.testing).toBeNull();
      const template = Template.fromStack(build(UDP, [], STAGING).stack);

      template.hasResourceProperties("AWS::Lambda::Function", {
        FunctionName: "gateway-staging-udp",
      });
      expect(
        Object.keys(template.findResources("AWS::Lambda::Function")),
      ).toHaveLength(1);
      expect(
        Object.keys(
          template.findResources("AWS::Logs::LogGroup", {
            Properties: { LogGroupName: "/flex/gateway/staging/udp/mock" },
          }),
        ),
      ).toEqual([]);
      expect(
        Object.keys(
          template.findResources("AWS::IAM::Role", {
            Properties: { RoleName: "gateway-staging-udp-mock-execution" },
          }),
        ),
      ).toEqual([]);
      template.resourceCountIs("AWS::Lambda::Alias", 1);
    });
  });
});
