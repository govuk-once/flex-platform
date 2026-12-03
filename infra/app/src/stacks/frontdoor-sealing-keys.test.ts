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

  // Nothing waits on it.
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
          expect(stack.dependencies).not.toContain(name);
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

  it("lets no one decrypt with the KMS key, and key rotation alone encrypt with it", () => {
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
          // No condition: no role is left out of it.
          {
            Sid: "DenyDecryptToAllButItsReaders",
            Effect: "Deny",
            Principal: { AWS: "*" },
            Action: "kms:Decrypt",
            Resource: "*",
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

  it("gives no role in the stack kms:Decrypt on any key", () => {
    const template = Template.fromStack(build());
    const roles = Object.values(template.findResources("AWS::IAM::Role"));

    expect(roles.length).toBeGreaterThan(0);
    expect(JSON.stringify(roles)).not.toContain("kms:Decrypt");
    expect(JSON.stringify(roles)).not.toContain('"kms:*"');
    template.resourceCountIs("AWS::IAM::Policy", 0);
    template.resourceCountIs("AWS::IAM::ManagedPolicy", 0);
  });

  it.each(["private", "public"])(
    "keeps the %s keys where key rotation alone reads them, retained",
    (name) => {
      const template = Template.fromStack(build());
      const resource = [table(name), `${table(name)}/index/*`];

      template.hasResource("AWS::DynamoDB::Table", {
        Properties: {
          TableName: `frontdoor-${DEV.name}-sealing-${name}-keys`,
          DeletionProtectionEnabled: true,
          PointInTimeRecoverySpecification: {
            PointInTimeRecoveryEnabled: true,
          },
          // No statement admits anyone: rotation's own policy is all that reads them.
          ResourcePolicy: {
            PolicyDocument: {
              Statement: [
                {
                  Sid: "DenyOthersAllButManagingTheTable",
                  Effect: "Deny",
                  Principal: { AWS: "*" },
                  NotAction: [...TABLE_MANAGEMENT_ACTIONS],
                  Resource: resource,
                  Condition: {
                    ArnNotLike: { "aws:PrincipalArn": [ROTATION_ROLE] },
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
                  Condition: {
                    ArnLike: { "aws:PrincipalArn": [ROTATION_ROLE] },
                  },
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
    },
  );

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
  it("builds key rotation with the sealing keys' policy, KMS key and tables", () => {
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

  it("holds nothing of the caller token's, and reads nothing back from a deployment", () => {
    const template = Template.fromStack(build());
    const text = JSON.stringify(template.toJSON());

    expect(text).not.toContain("caller-token");
    expect(text).not.toContain(`frontdoor-${DEV.name}-edge`);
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
