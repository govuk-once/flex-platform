import { readFileSync } from "node:fs";
import path from "node:path";

import { SIGNING_KEY_REGION } from "@repo/frontdoor-shared";
import { cdkApp, TABLE_MANAGEMENT_ACTIONS } from "@repo/infra-constructs";
import { Match, Template } from "aws-cdk-lib/assertions";
import { assert, describe, expect, it } from "vitest";

import { FIXTURE_STAGES, synthesizedStage } from "../../test/helpers.ts";
import { STAGES } from "../config/stages.ts";
import { DEPLOY_WAVES, deployWaves } from "../deploy-waves.ts";
import { inventory } from "../inventory.ts";
import { frontdoorStackName } from "./frontdoor.ts";
import { frontdoorCallerTokenKeysStackName } from "./frontdoor-keys.ts";
import {
  FrontdoorSealingKeysStack,
  frontdoorSealingKeysStackName,
} from "./frontdoor-sealing-keys.ts";

const PROD = FIXTURE_STAGES[2];
const [DEV] = PROD.environments;
const { account: ACCOUNT } = DEV.frontdoor;
const ROTATION_ROLE = `arn:aws:iam::${ACCOUNT}:role/frontdoor-${DEV.name}-sealing-key-rotation`;
const JWKS_ROLE = `arn:aws:iam::${ACCOUNT}:role/frontdoor-${DEV.name}-jwks`;
// The edge's role, which the frontdoor's stack creates, in us-east-1.
const EDGE_ROLE = `arn:aws:iam::${ACCOUNT}:role/frontdoor-${DEV.name}-edge`;
const table = (name: string) =>
  `arn:aws:dynamodb:eu-west-2:${ACCOUNT}:table/frontdoor-${DEV.name}-sealing-${name}-keys`;

function build() {
  return new FrontdoorSealingKeysStack(cdkApp(), DEV);
}

interface Statement {
  readonly Sid?: string;
  readonly Effect: string;
  readonly Action?: string | string[];
  readonly Resource?: unknown;
  readonly Condition?: unknown;
}

// Every statement of every role's own policies, with the role's name.
function roleStatements(template: Template, roleName: string): Statement[] {
  const [role, ...others] = Object.values(
    template.findResources("AWS::IAM::Role", {
      Properties: { RoleName: roleName },
    }),
  );
  assert(role !== undefined);
  expect(others).toEqual([]);
  const { Policies, ManagedPolicyArns } = role.Properties as {
    Policies: { PolicyDocument: { Statement: Statement[] } }[];
    ManagedPolicyArns?: unknown;
  };
  expect(ManagedPolicyArns).toBeUndefined();
  return Policies.flatMap(({ PolicyDocument }) => PolicyDocument.Statement);
}

const actionsOf = (statements: readonly Statement[]) =>
  statements.flatMap(({ Action }) => Action ?? []).sort();

describe("FrontdoorSealingKeysStack", () => {
  it("is one per environment, in the frontdoor account in eu-west-2, protected from deletion", () => {
    const assembly = synthesizedStage(PROD);

    for (const environment of PROD.environments) {
      const stack = assembly.getStackByName(
        frontdoorSealingKeysStackName(environment),
      );
      expect(stack.stackName).toBe(
        `frontdoor-${environment.name}-sealing-keys`,
      );
      expect(stack.environment).toMatchObject({
        account: environment.frontdoor.account,
        region: "eu-west-2",
      });
      expect(stack.terminationProtection).toBe(true);
    }
    expect(SIGNING_KEY_REGION).toBe("eu-west-2");
  });

  // The frontdoor's stack reads the host this one writes, and nothing else waits on it.
  it.each(
    [...FIXTURE_STAGES, ...STAGES].map((stage) => [stage.name, stage] as const),
  )(
    "depends on no stack in %s, deploys in the first wave, and moves the frontdoor's stack to no later one",
    (_, stage) => {
      const stacks = inventory(synthesizedStage(stage));
      const sealing = new Set(
        stage.environments.map(frontdoorSealingKeysStackName),
      );
      const wavesOf = (planned: typeof stacks) =>
        deployWaves(planned).map((wave) =>
          wave.flatMap(({ stacks: names }) => names),
        );
      const waves = wavesOf(stacks);
      // The stage as it was planned before these stacks were added.
      const without = wavesOf(
        stacks
          .filter(({ name }) => !sealing.has(name))
          .map((stack) => ({
            ...stack,
            dependencies: stack.dependencies.filter(
              (name) => !sealing.has(name),
            ),
          })),
      );

      expect(waves.length).toBeLessThanOrEqual(DEPLOY_WAVES);
      expect(waves).toHaveLength(without.length);
      for (const environment of stage.environments) {
        const name = frontdoorSealingKeysStackName(environment);
        const frontdoor = frontdoorStackName(environment);
        expect(
          stacks.find((stack) => stack.name === name)?.dependencies,
        ).toEqual([]);
        expect(waves[0]).toContain(name);
        expect(waves.at(-1)).toContain(frontdoor);
        expect(waves.findIndex((wave) => wave.includes(frontdoor))).toBe(
          without.findIndex((wave) => wave.includes(frontdoor)),
        );
        for (const stack of stacks) {
          if (stack.name === frontdoor) {
            expect(stack.dependencies).toContain(name);
          } else {
            expect(stack.dependencies).not.toContain(name);
          }
        }
      }
    },
  );

  it("holds a KMS key of the kind's own, retained, by its alias", () => {
    const template = Template.fromStack(build());

    template.resourceCountIs("AWS::KMS::Alias", 1);
    template.hasResourceProperties("AWS::KMS::Alias", {
      AliasName: `alias/frontdoor-${DEV.name}-sealing`,
    });
    template.hasResource("AWS::KMS::Key", {
      Properties: Match.objectLike({
        Description: "Wraps the sealing keys' private keys",
        EnableKeyRotation: true,
      }),
      DeletionPolicy: "Retain",
      UpdateReplacePolicy: "Retain",
    });
  });

  it("lets the edge's role alone decrypt with the KMS key, named exactly, and key rotation alone encrypt with it", () => {
    expect(EDGE_ROLE).not.toMatch(/[*?]/);
    Template.fromStack(build()).hasResourceProperties("AWS::KMS::Key", {
      Description: "Wraps the sealing keys' private keys",
      KeyPolicy: {
        Statement: [
          // CDK's default, which leaves managing the key to IAM. Every other statement denies.
          {
            Effect: "Allow",
            Principal: { AWS: `arn:aws:iam::${ACCOUNT}:root` },
            Action: "kms:*",
            Resource: "*",
          },
          {
            Sid: "DenyDecryptToAllButItsReaders",
            Effect: "Deny",
            Principal: { AWS: "*" },
            Action: "kms:Decrypt",
            Resource: "*",
            Condition: { ArnNotLike: { "aws:PrincipalArn": [EDGE_ROLE] } },
          },
          Match.objectLike({
            Sid: "DenyEncryptingToAllButKeyRotation",
            Effect: "Deny",
            Condition: { ArnNotLike: { "aws:PrincipalArn": [ROTATION_ROLE] } },
          }),
          Match.objectLike({
            Sid: "DenyKeyRotationAllButItsWork",
            Effect: "Deny",
            Condition: { ArnLike: { "aws:PrincipalArn": [ROTATION_ROLE] } },
          }),
          Match.objectLike({
            Sid: "DenyReEncryptOntoAnotherKey",
            Effect: "Deny",
            Action: "kms:ReEncrypt*",
          }),
        ],
      },
    });
  });

  // The edge's role is the frontdoor's stack's. Nothing this stack creates decrypts.
  it("gives no role in the stack kms:Decrypt on any key", () => {
    const template = Template.fromStack(build());
    const roles = Object.values(template.findResources("AWS::IAM::Role"));

    expect(roles.length).toBeGreaterThan(0);
    expect(JSON.stringify(roles)).not.toContain("kms:Decrypt");
    expect(JSON.stringify(roles)).not.toContain('"kms:*"');
    template.resourceCountIs("AWS::IAM::Policy", 0);
    template.resourceCountIs("AWS::IAM::ManagedPolicy", 0);
  });

  it("lets the edge's role alone, named exactly, scan the private keys, and do nothing else to them, retained", () => {
    const template = Template.fromStack(build());
    const resource = [table("private"), `${table("private")}/index/*`];

    template.hasResource("AWS::DynamoDB::Table", {
      Properties: {
        TableName: `frontdoor-${DEV.name}-sealing-private-keys`,
        DeletionProtectionEnabled: true,
        PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
        ResourcePolicy: {
          PolicyDocument: {
            Statement: [
              {
                Sid: "AllowItsReadersToScan",
                Effect: "Allow",
                Principal: { AWS: `arn:aws:iam::${ACCOUNT}:root` },
                Action: "dynamodb:Scan",
                Resource: table("private"),
                Condition: { ArnLike: { "aws:PrincipalArn": [EDGE_ROLE] } },
              },
              {
                Sid: "DenyOthersAllButManagingTheTable",
                Effect: "Deny",
                Principal: { AWS: "*" },
                NotAction: [...TABLE_MANAGEMENT_ACTIONS],
                Resource: resource,
                Condition: {
                  ArnNotLike: {
                    "aws:PrincipalArn": [EDGE_ROLE, ROTATION_ROLE],
                  },
                },
              },
              {
                Sid: "DenyKeyRotationAllButItsWork",
                Effect: "Deny",
                Principal: { AWS: "*" },
                NotAction: [
                  "dynamodb:DeleteItem",
                  "dynamodb:PutItem",
                  "dynamodb:Scan",
                ],
                Resource: resource,
                Condition: { ArnLike: { "aws:PrincipalArn": [ROTATION_ROLE] } },
              },
              {
                Sid: "DenyReadersAllButItsWork",
                Effect: "Deny",
                Principal: { AWS: "*" },
                NotAction: "dynamodb:Scan",
                Resource: resource,
                Condition: { ArnLike: { "aws:PrincipalArn": [EDGE_ROLE] } },
              },
            ],
            Version: "2012-10-17",
          },
        },
      },
      DeletionPolicy: "Retain",
      UpdateReplacePolicy: "Retain",
    });
  });

  it("lets the JWKS function's role alone, named exactly, scan the public keys, and do nothing else to them", () => {
    const template = Template.fromStack(build());
    const resource = [table("public"), `${table("public")}/index/*`];

    expect(JWKS_ROLE).not.toMatch(/[*?]/);
    template.hasResource("AWS::DynamoDB::Table", {
      Properties: {
        TableName: `frontdoor-${DEV.name}-sealing-public-keys`,
        DeletionProtectionEnabled: true,
        ResourcePolicy: {
          PolicyDocument: {
            Statement: [
              {
                Sid: "AllowItsReadersToScan",
                Effect: "Allow",
                Principal: { AWS: `arn:aws:iam::${ACCOUNT}:root` },
                Action: "dynamodb:Scan",
                Resource: table("public"),
                Condition: { ArnLike: { "aws:PrincipalArn": [JWKS_ROLE] } },
              },
              {
                Sid: "DenyOthersAllButManagingTheTable",
                Effect: "Deny",
                Principal: { AWS: "*" },
                NotAction: [...TABLE_MANAGEMENT_ACTIONS],
                Resource: resource,
                Condition: {
                  ArnNotLike: {
                    "aws:PrincipalArn": [JWKS_ROLE, ROTATION_ROLE],
                  },
                },
              },
              {
                Sid: "DenyKeyRotationAllButItsWork",
                Effect: "Deny",
                Principal: { AWS: "*" },
                NotAction: [
                  "dynamodb:DeleteItem",
                  "dynamodb:PutItem",
                  "dynamodb:Scan",
                ],
                Resource: resource,
                Condition: { ArnLike: { "aws:PrincipalArn": [ROTATION_ROLE] } },
              },
              {
                Sid: "DenyReadersAllButItsWork",
                Effect: "Deny",
                Principal: { AWS: "*" },
                NotAction: "dynamodb:Scan",
                Resource: resource,
                Condition: { ArnLike: { "aws:PrincipalArn": [JWKS_ROLE] } },
              },
            ],
            Version: "2012-10-17",
          },
        },
      },
      DeletionPolicy: "Retain",
      UpdateReplacePolicy: "Retain",
    });
    // No other account is named anywhere in the stack.
    const accounts = JSON.stringify(template.toJSON()).match(/\b\d{12}\b/g);
    expect(new Set(accounts)).toEqual(new Set([ACCOUNT]));
  });

  it("runs the kind's own key rotation, with its schedule, alarm and log group, each named for the kind", () => {
    const template = Template.fromStack(build());

    template.hasResourceProperties("AWS::Lambda::Function", {
      FunctionName: `frontdoor-${DEV.name}-sealing-key-rotation`,
      ReservedConcurrentExecutions: 1,
    });
    template.hasResourceProperties("AWS::Scheduler::Schedule", {
      Name: `frontdoor-${DEV.name}-sealing-key-rotation`,
      ScheduleExpression: "rate(15 minutes)",
      State: "ENABLED",
    });
    template.hasResourceProperties("AWS::CloudWatch::Alarm", {
      AlarmName: `frontdoor-${DEV.name}-sealing-key-rotation-failed`,
    });
    template.hasResourceProperties("AWS::Logs::LogGroup", {
      LogGroupName: `/flex/frontdoor/${DEV.name}/sealing-key-rotation`,
    });
    template.hasResourceProperties("AWS::IAM::Role", {
      RoleName: `frontdoor-${DEV.name}-sealing-key-rotation-schedule`,
    });

    const statements = roleStatements(
      template,
      `frontdoor-${DEV.name}-sealing-key-rotation`,
    );
    expect(actionsOf(statements)).toEqual([
      "dynamodb:DeleteItem",
      "dynamodb:PutItem",
      "dynamodb:Scan",
      "kms:Encrypt",
      "kms:GenerateDataKey*",
      "kms:GenerateDataKeyPairWithoutPlaintext",
      "kms:ReEncryptFrom",
      "kms:ReEncryptTo",
      "logs:CreateLogStream",
      "logs:PutLogEvents",
    ]);
    // Under the sealing keys' KMS key and purpose alone.
    expect(
      statements.filter(({ Action }) =>
        JSON.stringify(Action).includes("kms:GenerateDataKeyPair"),
      ),
    ).toEqual([
      expect.objectContaining({
        Condition: {
          "ForAnyValue:StringEquals": {
            "kms:ResourceAliases": `alias/frontdoor-${DEV.name}-sealing`,
          },
          StringEquals: { "kms:EncryptionContext:purpose": "flex-sealing" },
        },
      }),
    ]);
  });

  // The function's code as CDK staged it for upload, found by the key the function names.
  it("builds each function with the sealing keys' tables, and key rotation with their policy and KMS key", () => {
    const app = cdkApp();
    const template = Template.fromStack(
      new FrontdoorSealingKeysStack(app, DEV),
    );
    const { directory } = app.synth();
    const code = (functionName: string) => {
      const [fn] = Object.values(
        template.findResources("AWS::Lambda::Function", {
          Properties: { FunctionName: functionName },
        }),
      );
      const key = (fn?.Properties as { Code: { S3Key: string } }).Code.S3Key;
      return readFileSync(
        path.join(directory, `asset.${key.replace(/\.zip$/, "")}`, "index.js"),
        "utf8",
      );
    };

    expect(code(`frontdoor-${DEV.name}-jwks`)).toContain(
      `publicKeysTable: "frontdoor-${DEV.name}-sealing-public-keys"`,
    );
    const rotation = code(`frontdoor-${DEV.name}-sealing-key-rotation`);
    expect(rotation).toContain('keyPairSpec: "RSA_4096"');
    expect(rotation).toContain('purpose: "flex-sealing"');
    expect(rotation).not.toContain("flex-caller-token");
    expect(rotation).toContain(
      `keyAlias: "alias/frontdoor-${DEV.name}-sealing"`,
    );
    expect(rotation).toContain(
      `privateKeysTable: "frontdoor-${DEV.name}-sealing-private-keys"`,
    );
    expect(rotation).toContain(
      `publicKeysTable: "frontdoor-${DEV.name}-sealing-public-keys"`,
    );
  });

  it("holds the JWKS function, whose role may scan the public keys and write its logs, and nothing else", () => {
    const template = Template.fromStack(build());

    template.hasResourceProperties("AWS::Lambda::Function", {
      FunctionName: `frontdoor-${DEV.name}-jwks`,
      LoggingConfig: { LogGroup: { Ref: Match.stringLikeRegexp("^JwksLogs") } },
    });
    template.hasResourceProperties("AWS::Logs::LogGroup", {
      LogGroupName: `/flex/frontdoor/${DEV.name}/jwks`,
      RetentionInDays: 365,
    });

    const statements = roleStatements(template, `frontdoor-${DEV.name}-jwks`);
    expect(actionsOf(statements)).toEqual([
      "dynamodb:Scan",
      "kms:Encrypt",
      "kms:GenerateDataKey*",
      "logs:CreateLogStream",
      "logs:PutLogEvents",
    ]);
    expect(
      statements.filter(({ Action }) => Action === "dynamodb:Scan"),
    ).toEqual([
      { Effect: "Allow", Action: "dynamodb:Scan", Resource: table("public") },
    ]);
    // The key it may use is its log group's, through CloudWatch Logs, never the sealing keys'.
    expect(
      statements.filter(({ Action }) =>
        JSON.stringify(Action).includes("kms:"),
      ),
    ).toEqual([
      expect.objectContaining({
        Resource: {
          "Fn::GetAtt": [expect.stringMatching(/^LogGroupKey/), "Arn"],
        },
        Condition: expect.objectContaining({
          StringEquals: { "kms:ViaService": "logs.eu-west-2.amazonaws.com" },
        }) as unknown,
      }),
    ]);
  });

  it("gives the function a URL only CloudFront may call, and writes its host to us-east-1 for the distribution", () => {
    const template = Template.fromStack(build());

    template.resourceCountIs("AWS::Lambda::Url", 1);
    template.hasResourceProperties("AWS::Lambda::Url", { AuthType: "AWS_IAM" });
    const [urlId] = Object.keys(template.findResources("AWS::Lambda::Url"));
    const writers = Object.values(
      template.findResources("Custom::CrossRegionParameter"),
    );
    expect(writers).toHaveLength(1);
    const create = JSON.stringify(
      (writers[0]?.Properties as { Create: unknown }).Create,
    );
    expect(create).toContain("/flex/cross-region/frontdoor/jwks-origin-host");
    expect(create).toContain("us-east-1");
    expect(create).toContain(urlId);
    template.hasResourceProperties("AWS::Logs::LogGroup", {
      LogGroupName: `/flex/frontdoor/${DEV.name}/jwks-origin-host-writer`,
    });
  });

  it("holds the JWKS invalidation function, which the public keys' stream invokes, and whose role reads that stream and the distribution's ID", () => {
    const template = Template.fromStack(build());
    const [tableId] = Object.keys(
      template.findResources("AWS::DynamoDB::Table", {
        Properties: { TableName: `frontdoor-${DEV.name}-sealing-public-keys` },
      }),
    );
    assert(tableId !== undefined);
    const stream = { "Fn::GetAtt": [tableId, "StreamArn"] };

    // Key IDs alone: the stream is no way to an item.
    template.hasResourceProperties("AWS::DynamoDB::Table", {
      TableName: `frontdoor-${DEV.name}-sealing-public-keys`,
      StreamSpecification: { StreamViewType: "KEYS_ONLY" },
    });
    template.hasResourceProperties("AWS::DynamoDB::Table", {
      TableName: `frontdoor-${DEV.name}-sealing-private-keys`,
      StreamSpecification: Match.absent(),
    });
    template.hasResourceProperties("AWS::Lambda::Function", {
      FunctionName: `frontdoor-${DEV.name}-jwks-invalidation`,
    });
    template.resourceCountIs("AWS::Lambda::EventSourceMapping", 1);
    template.hasResourceProperties("AWS::Lambda::EventSourceMapping", {
      EventSourceArn: stream,
      MaximumRecordAgeInSeconds: 3600,
    });
    template.hasResourceProperties("AWS::CloudWatch::Alarm", {
      AlarmName: `frontdoor-${DEV.name}-jwks-invalidation-failed`,
    });
    template.hasResourceProperties("AWS::Logs::LogGroup", {
      LogGroupName: `/flex/frontdoor/${DEV.name}/jwks-invalidation`,
      RetentionInDays: 365,
    });

    const statements = roleStatements(
      template,
      `frontdoor-${DEV.name}-jwks-invalidation`,
    );
    // No invalidation: the distribution's stack grants it, naming the distribution.
    expect(actionsOf(statements)).toEqual([
      "dynamodb:DescribeStream",
      "dynamodb:GetRecords",
      "dynamodb:GetShardIterator",
      "dynamodb:ListStreams",
      "kms:Encrypt",
      "kms:GenerateDataKey*",
      "logs:CreateLogStream",
      "logs:PutLogEvents",
      "ssm:GetParameter",
    ]);
    expect(
      statements.filter(({ Action }) => Action === "ssm:GetParameter"),
    ).toEqual([
      {
        Effect: "Allow",
        Action: "ssm:GetParameter",
        Resource: `arn:aws:ssm:eu-west-2:${ACCOUNT}:parameter/flex/cross-region/frontdoor/distribution-id`,
      },
    ]);
    expect(
      statements.filter(({ Action }) =>
        JSON.stringify(Action).includes("dynamodb:GetRecords"),
      ),
    ).toEqual([expect.objectContaining({ Resource: stream })]);
  });

  it("holds nothing of the caller token's, and reads nothing back from a deployment", () => {
    const template = Template.fromStack(build());
    const text = JSON.stringify(template.toJSON());

    expect(text).not.toContain("caller-token");
    template.resourceCountIs("AWS::SecretsManager::Secret", 0);
    const { Parameters } = template.toJSON() as {
      Parameters: Record<string, unknown>;
    };
    expect(Object.keys(Parameters)).toEqual(["BootstrapVersion"]);
  });

  it("names its stack from the environment alone, beside the caller token's", () => {
    expect(frontdoorSealingKeysStackName(DEV)).toBe(
      "frontdoor-dev-sealing-keys",
    );
    expect(frontdoorCallerTokenKeysStackName(DEV)).toBe(
      "frontdoor-dev-caller-token-keys",
    );
  });
});
