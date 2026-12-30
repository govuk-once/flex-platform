import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { App } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { assert, describe, expect, it } from "vitest";

import { stackIn, wrappingKeyIn } from "../test/helpers.ts";
import { JwksInvalidation } from "./jwks-invalidation.ts";
import { KeyRotation } from "./key-rotation.ts";

const ACCOUNT = "123456789012";
const LOG_GROUP_ARN = `arn:aws:logs:eu-west-2:${ACCOUNT}:log-group:/flex/frontdoor/sandbox/jwks-invalidation`;
const PARAMETER_ARN = `arn:aws:ssm:eu-west-2:${ACCOUNT}:parameter/flex/cross-region/frontdoor/distribution-id`;

function build({ nag = false, stream = true } = {}) {
  const stack = stackIn("eu-west-2", nag);
  const rotation = new KeyRotation(stack, "KeyRotation", {
    environment: "sandbox",
    kind: "sealing",
    wrappingKey: wrappingKeyIn(stack, "sealing"),
    privateKeyReaderRoleArns: [],
    publicKeyReaderRoleArns: [],
    publicKeysStream: stream,
  });
  const invalidation = new JwksInvalidation(stack, "JwksInvalidation", {
    environment: "sandbox",
    publicKeys: rotation.publicKeys,
  });
  return { stack, invalidation };
}

// The public keys table's stream, as the template refers to it.
function streamOf(template: Template) {
  const [table] = Object.entries(template.findResources("AWS::DynamoDB::Table"))
    .filter(
      ([, { Properties }]) =>
        (Properties as { TableName: string }).TableName ===
        "frontdoor-sandbox-sealing-public-keys",
    )
    .map(([id]) => id);
  assert(table !== undefined);
  return { "Fn::GetAtt": [table, "StreamArn"] };
}

describe("JwksInvalidation", () => {
  it("has no unacknowledged cdk-nag finding", () => {
    expect(() => Template.fromStack(build({ nag: true }).stack)).not.toThrow();
  });

  it("is named for its environment, and logs to a group of its own", () => {
    const template = Template.fromStack(build().stack);

    template.hasResourceProperties("AWS::Lambda::Function", {
      FunctionName: "frontdoor-sandbox-jwks-invalidation",
      Runtime: "nodejs26.x",
      Architectures: ["arm64"],
      Handler: "index.handler",
      Timeout: 30,
      LoggingConfig: {
        LogGroup: { Ref: Match.stringLikeRegexp("^JwksInvalidationLogs") },
      },
    });
    template.hasResource("AWS::Logs::LogGroup", {
      Properties: {
        LogGroupName: "/flex/frontdoor/sandbox/jwks-invalidation",
        RetentionInDays: 365,
      },
      DeletionPolicy: "Retain",
    });
  });

  it("is built with the parameter that holds the distribution's ID", () => {
    const { stack } = build();
    const app = stack.node.root;
    assert.instanceOf(app, App);
    const { directory } = app.synth();
    const bundles = readdirSync(directory)
      .filter((name) => name.startsWith("asset."))
      .map((name) =>
        readFileSync(path.join(directory, name, "index.js"), "utf8"),
      );

    expect(
      bundles.filter((code) =>
        code.includes(
          'distributionIdParameter: "/flex/cross-region/frontdoor/distribution-id"',
        ),
      ),
    ).toHaveLength(1);
  });

  it("is invoked by the public keys table's stream, for every change, and given a change again for an hour", () => {
    const template = Template.fromStack(build().stack);

    template.resourceCountIs("AWS::Lambda::EventSourceMapping", 1);
    template.hasResourceProperties("AWS::Lambda::EventSourceMapping", {
      EventSourceArn: streamOf(template),
      FunctionName: {
        Ref: Match.stringLikeRegexp("^JwksInvalidationFunction"),
      },
      StartingPosition: "TRIM_HORIZON",
      BatchSize: 100,
      MaximumRecordAgeInSeconds: 3600,
      FilterCriteria: Match.absent(),
      MaximumRetryAttempts: Match.absent(),
    });
  });

  it("runs as a role that may read that stream and the distribution's ID, and write its logs, and nothing else", () => {
    const template = Template.fromStack(build().stack);

    template.resourceCountIs("AWS::IAM::Policy", 0);
    template.resourceCountIs("AWS::IAM::ManagedPolicy", 0);
    template.hasResourceProperties("AWS::IAM::Role", {
      RoleName: "frontdoor-sandbox-jwks-invalidation",
      AssumeRolePolicyDocument: {
        Statement: [
          {
            Effect: "Allow",
            Principal: { Service: "lambda.amazonaws.com" },
            Action: "sts:AssumeRole",
          },
        ],
      },
      ManagedPolicyArns: Match.absent(),
      Policies: [
        {
          PolicyName: "JwksInvalidation",
          PolicyDocument: {
            Statement: [
              {
                Effect: "Allow",
                Action: ["logs:CreateLogStream", "logs:PutLogEvents"],
                Resource: `${LOG_GROUP_ARN}:*`,
              },
              {
                Effect: "Allow",
                Action: ["kms:Encrypt", "kms:GenerateDataKey*"],
                Resource: {
                  "Fn::GetAtt": [Match.stringLikeRegexp("LogGroupKey"), "Arn"],
                },
                Condition: {
                  StringEquals: {
                    "kms:ViaService": "logs.eu-west-2.amazonaws.com",
                  },
                  ArnEquals: {
                    "kms:EncryptionContext:aws:logs:arn": LOG_GROUP_ARN,
                  },
                },
              },
              {
                Effect: "Allow",
                Action: [
                  "dynamodb:DescribeStream",
                  "dynamodb:GetRecords",
                  "dynamodb:GetShardIterator",
                ],
                Resource: streamOf(template),
              },
              {
                Effect: "Allow",
                Action: "dynamodb:ListStreams",
                Resource: "*",
              },
              {
                Effect: "Allow",
                Action: "ssm:GetParameter",
                Resource: PARAMETER_ARN,
              },
            ],
            Version: "2012-10-17",
          },
        },
      ],
    });
  });

  it("alarms on failures in two of three five-minute periods, with no action", () => {
    const template = Template.fromStack(build().stack);

    template.hasResourceProperties("AWS::CloudWatch::Alarm", {
      AlarmName: "frontdoor-sandbox-jwks-invalidation-failed",
      Namespace: "AWS/Lambda",
      MetricName: "Errors",
      Dimensions: [
        {
          Name: "FunctionName",
          Value: { Ref: Match.stringLikeRegexp("^JwksInvalidationFunction") },
        },
      ],
      Statistic: "Sum",
      Period: 300,
      Threshold: 1,
      ComparisonOperator: "GreaterThanOrEqualToThreshold",
      EvaluationPeriods: 3,
      DatapointsToAlarm: 2,
      TreatMissingData: "notBreaching",
      AlarmActions: Match.absent(),
    });
  });

  it("refuses a table with no stream", () => {
    expect(() => build({ stream: false })).toThrow(
      "Test/JwksInvalidation: the public keys table has no stream to invoke the function",
    );
  });
});
