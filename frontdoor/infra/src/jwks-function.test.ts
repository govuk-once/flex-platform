import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { App } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { assert, describe, expect, it } from "vitest";

import { stackIn } from "../test/helpers.ts";
import { JWKS_CONCURRENCY, JwksFunction } from "./jwks-function.ts";

const ACCOUNT = "123456789012";
const TABLE = "frontdoor-sandbox-sealing-public-keys";
const TABLE_ARN = `arn:aws:dynamodb:eu-west-2:${ACCOUNT}:table/${TABLE}`;
const LOG_GROUP_ARN = `arn:aws:logs:eu-west-2:${ACCOUNT}:log-group:/flex/frontdoor/sandbox/jwks`;

function build(nag = false) {
  const stack = stackIn("eu-west-2", nag);
  const jwks = new JwksFunction(stack, "Jwks", {
    environment: "sandbox",
    publicKeysTableName: TABLE,
  });
  return { stack, jwks };
}

describe("JwksFunction", () => {
  it("has no unacknowledged cdk-nag finding", () => {
    expect(() => Template.fromStack(build(true).stack)).not.toThrow();
  });

  it("is named for its environment, bounded, and logs to a group of its own", () => {
    const template = Template.fromStack(build().stack);

    template.hasResourceProperties("AWS::Lambda::Function", {
      FunctionName: "frontdoor-sandbox-jwks",
      Runtime: "nodejs26.x",
      Architectures: ["arm64"],
      Handler: "index.handler",
      Timeout: 10,
      ReservedConcurrentExecutions: JWKS_CONCURRENCY,
      LoggingConfig: { LogGroup: { Ref: Match.stringLikeRegexp("^JwksLogs") } },
    });
    template.hasResource("AWS::Logs::LogGroup", {
      Properties: {
        LogGroupName: "/flex/frontdoor/sandbox/jwks",
        RetentionInDays: 365,
      },
      DeletionPolicy: "Retain",
    });
  });

  it("is built with the table it reads", () => {
    const { stack } = build();
    const app = stack.node.root;
    assert.instanceOf(app, App);
    const { directory } = app.synth();
    const [asset] = readdirSync(directory).filter((name) =>
      name.startsWith("asset."),
    );
    assert(asset !== undefined);

    expect(
      readFileSync(path.join(directory, asset, "index.js"), "utf8"),
    ).toContain(`publicKeysTable: "${TABLE}"`);
  });

  it("runs as a role that may scan its one table and write its logs, and nothing else", () => {
    const template = Template.fromStack(build().stack);

    template.resourceCountIs("AWS::IAM::Role", 1);
    template.resourceCountIs("AWS::IAM::Policy", 0);
    template.resourceCountIs("AWS::IAM::ManagedPolicy", 0);
    template.hasResourceProperties("AWS::IAM::Role", {
      RoleName: "frontdoor-sandbox-jwks",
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
          PolicyName: "Jwks",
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
                Action: "dynamodb:Scan",
                Resource: TABLE_ARN,
              },
            ],
            Version: "2012-10-17",
          },
        },
      ],
    });
  });

  it("has a URL that takes only signed requests, and admits CloudFront alone", () => {
    const { stack, jwks } = build();
    const template = Template.fromStack(stack);

    template.hasResourceProperties("AWS::Lambda::Url", {
      AuthType: "AWS_IAM",
    });
    const permissions = Object.values(
      template.findResources("AWS::Lambda::Permission"),
    ).map(
      ({ Properties }) =>
        Properties as {
          Action: string;
          Principal: string;
          SourceArn: string;
        },
    );
    expect(permissions.map(({ Action }) => Action).sort()).toEqual([
      "lambda:InvokeFunction",
      "lambda:InvokeFunctionUrl",
    ]);
    for (const permission of permissions) {
      expect(permission.Principal).toBe("cloudfront.amazonaws.com");
      expect(permission.SourceArn).toBe(
        `arn:aws:cloudfront::${ACCOUNT}:distribution/*`,
      );
    }
    // The host alone, for the distribution's stack to reach it at.
    const [urlId] = Object.keys(template.findResources("AWS::Lambda::Url"));
    expect(stack.resolve(jwks.urlHost)).toEqual({
      "Fn::Select": [
        2,
        { "Fn::Split": ["/", { "Fn::GetAtt": [urlId, "FunctionUrl"] }] },
      ],
    });
  });
});
