import { readFileSync } from "node:fs";
import path from "node:path";

import { buildKeyRotationFunction } from "@repo/frontdoor-key-rotation/build";
import { TABLE_MANAGEMENT_ACTIONS } from "@repo/infra-constructs";
import { sortedNames } from "@repo/utils/sorted-names";
import { App } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { assert, describe, expect, it } from "vitest";

import { stackIn } from "../test/helpers.ts";
import { KEY_KINDS } from "./key-kinds.ts";
import { KeyRotation, type KeyRotationProps } from "./key-rotation.ts";

const ACCOUNT = "123456789012";

const EDGE_ROLE = `arn:aws:iam::${ACCOUNT}:role/frontdoor-sandbox-edge`;
const ROTATION_ROLE = `arn:aws:iam::${ACCOUNT}:role/frontdoor-sandbox-caller-token-key-rotation`;
// Every gateway's role, by pattern, in two other accounts.
const GATEWAY_ROLES = [
  "arn:aws:iam::100000000003:role/gateway-sandbox-*",
  "arn:aws:iam::100000000004:role/gateway-sandbox-*",
];

const PROPS: KeyRotationProps = {
  environment: "sandbox",
  kind: "caller-token",
  keyAlias: "alias/frontdoor-sandbox-caller-token",
  privateKeyReaderRoleArns: [EDGE_ROLE],
  publicKeyReaderRoleArns: GATEWAY_ROLES,
};

function build(region = "eu-west-2", nag = false, props = PROPS) {
  const stack = stackIn(region, nag);
  new KeyRotation(stack, "KeyRotation", props);
  return { stack };
}

const root = (account: string) => `arn:aws:iam::${account}:root`;

function expectedPolicy(table: string, readers: string[], accounts: string[]) {
  const Resource = `arn:aws:dynamodb:eu-west-2:${ACCOUNT}:table/${table}`;
  const deny = (
    Sid: string,
    NotAction: string | string[],
    Condition: object,
  ) => ({
    Sid,
    Effect: "Deny",
    Principal: { AWS: "*" },
    NotAction,
    Resource: [Resource, `${Resource}/index/*`],
    Condition,
  });
  const principals = accounts.map(root);
  return {
    PolicyDocument: {
      Statement: [
        {
          Sid: "AllowItsReadersToScan",
          Effect: "Allow",
          Principal: {
            AWS: principals.length === 1 ? principals[0] : principals,
          },
          Action: "dynamodb:Scan",
          Resource,
          Condition: { ArnLike: { "aws:PrincipalArn": readers } },
        },
        deny(
          "DenyOthersAllButManagingTheTable",
          [...TABLE_MANAGEMENT_ACTIONS],
          {
            ArnNotLike: {
              "aws:PrincipalArn": sortedNames([ROTATION_ROLE, ...readers]),
            },
          },
        ),
        deny(
          "DenyKeyRotationAllButItsWork",
          ["dynamodb:DeleteItem", "dynamodb:PutItem", "dynamodb:Scan"],
          { ArnLike: { "aws:PrincipalArn": [ROTATION_ROLE] } },
        ),
        deny("DenyReadersAllButItsWork", "dynamodb:Scan", {
          ArnLike: { "aws:PrincipalArn": readers },
        }),
      ],
      Version: "2012-10-17",
    },
  };
}

describe("KeyRotation", () => {
  it("runs one copy at a time, every 15 minutes, logging to its own group", () => {
    const { stack } = build();
    const template = Template.fromStack(stack);
    template.hasResourceProperties("AWS::Lambda::Function", {
      FunctionName: "frontdoor-sandbox-caller-token-key-rotation",
      Runtime: "nodejs26.x",
      Handler: "index.handler",
      ReservedConcurrentExecutions: 1,
      LoggingConfig: {
        LogGroup: { Ref: Match.stringLikeRegexp("^KeyRotationLogs") },
      },
    });
    template.hasResourceProperties("AWS::Scheduler::Schedule", {
      Name: "frontdoor-sandbox-caller-token-key-rotation",
      Description: "Runs the caller token key rotation",
      ScheduleExpression: "rate(15 minutes)",
      FlexibleTimeWindow: { Mode: "OFF" },
      State: "ENABLED",
      Target: {
        Arn: {
          "Fn::GetAtt": [Match.stringLikeRegexp("^KeyRotationFunction"), "Arn"],
        },
        RoleArn: {
          "Fn::GetAtt": [
            Match.stringLikeRegexp("^KeyRotationSchedulerRole"),
            "Arn",
          ],
        },
        RetryPolicy: { MaximumRetryAttempts: 0, MaximumEventAgeInSeconds: 60 },
        Input: "{}",
      },
    });
    template.hasResourceProperties("AWS::Lambda::EventInvokeConfig", {
      FunctionName: { Ref: Match.stringLikeRegexp("^KeyRotationFunction") },
      Qualifier: "$LATEST",
      MaximumRetryAttempts: 0,
      MaximumEventAgeInSeconds: 300,
    });
    template.resourceCountIs("AWS::Events::Rule", 0);
    template.resourceCountIs("AWS::Lambda::Permission", 0);
    template.hasResourceProperties("AWS::Logs::LogGroup", {
      LogGroupName: "/flex/frontdoor/sandbox/caller-token-key-rotation",
    });
  });

  it("alarms on runs that fail in two of three periods, with no action", () => {
    Template.fromStack(build().stack).hasResourceProperties(
      "AWS::CloudWatch::Alarm",
      {
        AlarmName: "frontdoor-sandbox-caller-token-key-rotation-failed",
        AlarmDescription: Match.stringLikeRegexp(
          "^The caller token key rotation in sandbox failed .* See the caller token page ",
        ),
        Namespace: "AWS/Lambda",
        MetricName: "Errors",
        Dimensions: [
          {
            Name: "FunctionName",
            Value: { Ref: Match.stringLikeRegexp("^KeyRotationFunction") },
          },
        ],
        Statistic: "Sum",
        Period: 900,
        Threshold: 1,
        ComparisonOperator: "GreaterThanOrEqualToThreshold",
        EvaluationPeriods: 3,
        DatapointsToAlarm: 2,
        TreatMissingData: "notBreaching",
        AlarmActions: Match.absent(),
      },
    );
  });

  it("alarms on three periods with no run, with no action", () => {
    Template.fromStack(build().stack).hasResourceProperties(
      "AWS::CloudWatch::Alarm",
      {
        AlarmName: "frontdoor-sandbox-caller-token-key-rotation-missed",
        AlarmDescription: Match.stringLikeRegexp(
          "^The caller token key rotation in sandbox hasn't run .* See the caller token page ",
        ),
        Namespace: "AWS/Lambda",
        MetricName: "Invocations",
        Dimensions: [
          {
            Name: "FunctionName",
            Value: { Ref: Match.stringLikeRegexp("^KeyRotationFunction") },
          },
        ],
        Statistic: "Sum",
        Period: 900,
        Threshold: 1,
        ComparisonOperator: "LessThanThreshold",
        EvaluationPeriods: 3,
        TreatMissingData: "breaching",
        AlarmActions: Match.absent(),
      },
    );
  });

  it("builds the function with its kind's policy, KMS key and tables, and no other kind's", () => {
    const { stack } = build();
    const template = Template.fromStack(stack);
    const [resource] = Object.values(
      template.findResources("AWS::Lambda::Function"),
    );
    const app = App.of(stack);
    assert(app !== undefined);
    // CDK stages the asset in the app's output directory, named by the hash its key carries.
    const key = (resource?.Properties as { Code: { S3Key: string } }).Code
      .S3Key;
    const code = readFileSync(
      path.join(app.outdir, `asset.${key.replace(/\.zip$/, "")}`, "index.js"),
      "utf8",
    );

    expect(code).toBe(
      buildKeyRotationFunction({
        policy: KEY_KINDS["caller-token"].policy,
        keyAlias: "alias/frontdoor-sandbox-caller-token",
        privateKeysTable: "frontdoor-sandbox-caller-token-private-keys",
        publicKeysTable: "frontdoor-sandbox-caller-token-public-keys",
      }),
    );
    expect(code).toContain('purpose: "flex-caller-token"');
    expect(code).not.toContain("flex-sealing");
  });

  it("makes key pairs only under the signing key, by alias, for the caller token's purpose", () => {
    Template.fromStack(build().stack).hasResourceProperties("AWS::IAM::Role", {
      RoleName: "frontdoor-sandbox-caller-token-key-rotation",
      Policies: [
        {
          PolicyDocument: {
            Statement: Match.arrayWith([
              {
                Effect: "Allow",
                Action: "kms:GenerateDataKeyPairWithoutPlaintext",
                Resource: `arn:aws:kms:eu-west-2:${ACCOUNT}:key/*`,
                Condition: {
                  "ForAnyValue:StringEquals": {
                    "kms:ResourceAliases":
                      "alias/frontdoor-sandbox-caller-token",
                  },
                  StringEquals: {
                    "kms:EncryptionContext:purpose": "flex-caller-token",
                  },
                },
              },
            ]),
          },
        },
      ],
    });
  });

  it("checks a key decrypts only by encrypting it again under the same key, and can't decrypt", () => {
    const { stack } = build();
    const template = Template.fromStack(stack);
    template.hasResourceProperties("AWS::IAM::Role", {
      RoleName: "frontdoor-sandbox-caller-token-key-rotation",
      Policies: [
        {
          PolicyDocument: {
            Statement: Match.arrayWith([
              {
                Effect: "Allow",
                Action: ["kms:ReEncryptFrom", "kms:ReEncryptTo"],
                Resource: `arn:aws:kms:eu-west-2:${ACCOUNT}:key/*`,
                Condition: {
                  "ForAnyValue:StringEquals": {
                    "kms:ResourceAliases":
                      "alias/frontdoor-sandbox-caller-token",
                  },
                  StringEquals: {
                    "kms:EncryptionContext:purpose": "flex-caller-token",
                  },
                  Bool: { "kms:ReEncryptOnSameKey": "true" },
                },
              },
            ]),
          },
        },
      ],
    });
    expect(
      JSON.stringify(template.findResources("AWS::IAM::Role")),
    ).not.toContain("kms:Decrypt");
  });

  it("keeps the kind's keys in two tables, which only it may change, and only it and each table's readers read", () => {
    const { stack } = build();
    const template = Template.fromStack(stack);
    for (const [name, readers, accounts] of [
      ["frontdoor-sandbox-caller-token-private-keys", [EDGE_ROLE], [ACCOUNT]],
      [
        "frontdoor-sandbox-caller-token-public-keys",
        GATEWAY_ROLES,
        ["100000000003", "100000000004"],
      ],
    ] as const) {
      template.hasResource("AWS::DynamoDB::Table", {
        Properties: Match.exact({
          TableName: name,
          KeySchema: [{ AttributeName: "keyId", KeyType: "HASH" }],
          AttributeDefinitions: [
            { AttributeName: "keyId", AttributeType: "S" },
          ],
          BillingMode: "PAY_PER_REQUEST",
          PointInTimeRecoverySpecification: {
            PointInTimeRecoveryEnabled: true,
          },
          DeletionProtectionEnabled: true,
          ResourcePolicy: expectedPolicy(name, [...readers], [...accounts]),
        }),
        DeletionPolicy: "Retain",
        UpdateReplacePolicy: "Retain",
      });
    }
    template.resourceCountIs("AWS::DynamoDB::Table", 2);
  });

  it("gives the public keys a stream of key IDs alone when asked, and the private keys none", () => {
    const template = Template.fromStack(
      build("eu-west-2", false, { ...PROPS, publicKeysStream: true }).stack,
    );

    template.hasResourceProperties("AWS::DynamoDB::Table", {
      TableName: "frontdoor-sandbox-caller-token-public-keys",
      StreamSpecification: { StreamViewType: "KEYS_ONLY" },
    });
    template.hasResourceProperties("AWS::DynamoDB::Table", {
      TableName: "frontdoor-sandbox-caller-token-private-keys",
      StreamSpecification: Match.absent(),
    });
  });

  it("reads and changes only its tables", () => {
    Template.fromStack(build().stack).hasResourceProperties("AWS::IAM::Role", {
      Policies: [
        {
          PolicyDocument: {
            Statement: Match.arrayWith([
              {
                Effect: "Allow",
                Action: [
                  "dynamodb:DeleteItem",
                  "dynamodb:PutItem",
                  "dynamodb:Scan",
                ],
                Resource: [
                  `arn:aws:dynamodb:eu-west-2:${ACCOUNT}:table/frontdoor-sandbox-caller-token-private-keys`,
                  `arn:aws:dynamodb:eu-west-2:${ACCOUNT}:table/frontdoor-sandbox-caller-token-public-keys`,
                ],
              },
            ]),
          },
        },
      ],
    });
  });

  it("is run by a schedule whose role may only invoke the function, assumed only through the account's default schedule group", () => {
    Template.fromStack(build().stack).hasResourceProperties("AWS::IAM::Role", {
      RoleName: "frontdoor-sandbox-caller-token-key-rotation-schedule",
      AssumeRolePolicyDocument: Match.exact({
        Statement: [
          {
            Action: "sts:AssumeRole",
            Effect: "Allow",
            Principal: { Service: "scheduler.amazonaws.com" },
            Condition: {
              StringEquals: {
                "aws:SourceAccount": ACCOUNT,
                "aws:SourceArn": `arn:aws:scheduler:eu-west-2:${ACCOUNT}:schedule-group/default`,
              },
            },
          },
        ],
        Version: "2012-10-17",
      }),
      Policies: Match.exact([
        {
          PolicyName: "Invoke",
          PolicyDocument: {
            Statement: [
              {
                Action: "lambda:InvokeFunction",
                Effect: "Allow",
                Resource: {
                  "Fn::GetAtt": [
                    Match.stringLikeRegexp("^KeyRotationFunction"),
                    "Arn",
                  ],
                },
              },
            ],
            Version: "2012-10-17",
          },
        },
      ]),
    });
  });

  it("names everything for its kind, and holds its role to the kind's key and purpose", () => {
    const { stack } = build("eu-west-2", false, {
      environment: "sandbox",
      kind: "sealing",
      keyAlias: "alias/frontdoor-sandbox-sealing",
      privateKeyReaderRoleArns: [],
      publicKeyReaderRoleArns: [
        `arn:aws:iam::${ACCOUNT}:role/frontdoor-sandbox-jwks`,
      ],
    });
    const template = Template.fromStack(stack);

    template.hasResourceProperties("AWS::Lambda::Function", {
      FunctionName: "frontdoor-sandbox-sealing-key-rotation",
      ReservedConcurrentExecutions: 1,
    });
    template.hasResourceProperties("AWS::Scheduler::Schedule", {
      Name: "frontdoor-sandbox-sealing-key-rotation",
      Description: "Runs the sealing key rotation",
      ScheduleExpression: "rate(15 minutes)",
    });
    template.hasResourceProperties("AWS::CloudWatch::Alarm", {
      AlarmName: "frontdoor-sandbox-sealing-key-rotation-failed",
      AlarmDescription: Match.stringLikeRegexp(
        "^The sealing key rotation in sandbox failed .* See the sealing page ",
      ),
    });
    template.hasResourceProperties("AWS::Logs::LogGroup", {
      LogGroupName: "/flex/frontdoor/sandbox/sealing-key-rotation",
    });
    template.hasResourceProperties("AWS::IAM::Role", {
      RoleName: "frontdoor-sandbox-sealing-key-rotation-schedule",
    });
    for (const table of ["private", "public"]) {
      template.hasResourceProperties("AWS::DynamoDB::Table", {
        TableName: `frontdoor-sandbox-sealing-${table}-keys`,
      });
    }
    template.hasResourceProperties("AWS::IAM::Role", {
      RoleName: "frontdoor-sandbox-sealing-key-rotation",
      Policies: [
        {
          PolicyDocument: {
            Statement: Match.arrayWith([
              Match.objectLike({
                Action: "kms:GenerateDataKeyPairWithoutPlaintext",
                Condition: {
                  "ForAnyValue:StringEquals": {
                    "kms:ResourceAliases": "alias/frontdoor-sandbox-sealing",
                  },
                  StringEquals: {
                    "kms:EncryptionContext:purpose": "flex-sealing",
                  },
                },
              }),
              Match.objectLike({
                Action: ["kms:ReEncryptFrom", "kms:ReEncryptTo"],
                Condition: Match.objectLike({
                  StringEquals: {
                    "kms:EncryptionContext:purpose": "flex-sealing",
                  },
                }),
              }),
              Match.objectLike({
                Resource: [
                  `arn:aws:dynamodb:eu-west-2:${ACCOUNT}:table/frontdoor-sandbox-sealing-private-keys`,
                  `arn:aws:dynamodb:eu-west-2:${ACCOUNT}:table/frontdoor-sandbox-sealing-public-keys`,
                ],
              }),
            ]),
          },
        },
      ],
    });
  });

  it("admits no reader to a table that has none", () => {
    const { stack } = build("eu-west-2", false, {
      ...PROPS,
      publicKeyReaderRoleArns: [],
    });
    const template = Template.fromStack(stack);
    const policy = JSON.stringify(
      template.findResources("AWS::DynamoDB::Table"),
    );
    expect(policy.match(/AllowItsReadersToScan/g)).toHaveLength(1);
  });

  it("refuses a reader whose ARN names no account", () => {
    expect(() =>
      Template.fromStack(
        build("eu-west-2", false, {
          ...PROPS,
          publicKeyReaderRoleArns: ["arn:aws:iam::gateways:role/gateway-*"],
        }).stack,
      ),
    ).toThrow(
      "The role ARN arn:aws:iam::gateways:role/gateway-* names no account",
    );
  });

  it("refuses a private key reader named by a pattern, which would let every role it matches read", () => {
    for (const pattern of [
      `arn:aws:iam::${ACCOUNT}:role/frontdoor-sandbox-*`,
      `arn:aws:iam::${ACCOUNT}:role/frontdoor-sandbox-edg?`,
    ]) {
      expect(() =>
        build("eu-west-2", false, {
          ...PROPS,
          privateKeyReaderRoleArns: [EDGE_ROLE, pattern],
        }),
      ).toThrow(
        `The role that reads the private keys is named exactly, not by a pattern: ${pattern}`,
      );
    }
    // The public keys' readers are every gateway's role, by pattern.
    expect(() => build()).not.toThrow();
  });

  it("is built in the signing region alone", () => {
    expect(() => Template.fromStack(build("us-east-1").stack)).toThrow(
      "Key rotation runs in eu-west-2, beside the signing key, not us-east-1",
    );
  });

  it("has no unacknowledged cdk-nag finding", () => {
    expect(() =>
      Template.fromStack(build("eu-west-2", true).stack),
    ).not.toThrow();
  });
});
