import { readFileSync } from "node:fs";
import path from "node:path";

import { buildOriginRequestFunction } from "@repo/frontdoor-origin-request/build";
import { App } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { assert, describe, expect, it } from "vitest";

import { API_ACCOUNTS, ISSUERS, ROUTES, stackIn } from "../test/helpers.ts";
import { OriginRequestFunction } from "./origin-request-function.ts";

function build(region = "us-east-1", apiAccounts = API_ACCOUNTS) {
  const stack = stackIn(region);
  const originRequest = new OriginRequestFunction(stack, "OriginRequest", {
    environment: "sandbox",
    issuers: ISSUERS,
    routes: ROUTES,
    apiAccounts,
    mockGateways: null,
  });
  const app = stack.node.root;
  assert.instanceOf(app, App);
  return {
    app,
    originRequest,
    stack,
  };
}

// The private keys the edge reads, and the push ID's secret: both kinds' private keys tables; each
// kind's KMS key, by alias, for that kind's purpose alone, so neither grant decrypts the other
// kind's keys; and the secret, whose ARN Secrets Manager ends in six characters of its own.
const KEY_GRANTS = [
  {
    Action: "dynamodb:Scan",
    Effect: "Allow",
    Resource: [
      "arn:aws:dynamodb:eu-west-2:123456789012:table/frontdoor-sandbox-caller-token-private-keys",
      "arn:aws:dynamodb:eu-west-2:123456789012:table/frontdoor-sandbox-sealing-private-keys",
    ],
  },
  {
    Action: "kms:Decrypt",
    Effect: "Allow",
    Resource: "arn:aws:kms:eu-west-2:123456789012:key/*",
    Condition: {
      "ForAnyValue:StringEquals": {
        "kms:ResourceAliases": "alias/frontdoor-sandbox-caller-token",
      },
      StringEquals: { "kms:EncryptionContext:purpose": "flex-caller-token" },
    },
  },
  {
    Action: "kms:Decrypt",
    Effect: "Allow",
    Resource: "arn:aws:kms:eu-west-2:123456789012:key/*",
    Condition: {
      "ForAnyValue:StringEquals": {
        "kms:ResourceAliases": "alias/frontdoor-sandbox-sealing",
      },
      StringEquals: { "kms:EncryptionContext:purpose": "flex-sealing" },
    },
  },
  {
    Action: "secretsmanager:GetSecretValue",
    Effect: "Allow",
    Resource:
      "arn:aws:secretsmanager:eu-west-2:123456789012:secret:frontdoor-sandbox-push-id-secret-??????",
  },
];

describe("OriginRequestFunction", () => {
  it("refuses any region but us-east-1", () => {
    expect(() => Template.fromStack(build("eu-west-2").stack)).toThrow(
      "us-east-1",
    );
  });

  it("runs on Node.js 26 on x86-64, with 1,024 MB and 10 seconds, and is retained", () => {
    const { stack } = build();
    const template = Template.fromStack(stack);

    template.hasResource("AWS::Lambda::Function", {
      DeletionPolicy: "Retain",
      UpdateReplacePolicy: "Retain",
      Properties: {
        FunctionName: "frontdoor-sandbox-origin-request",
        Runtime: "nodejs26.x",
        Architectures: ["x86_64"],
        Handler: "index.handler",
        MemorySize: 1024,
        Timeout: 10,
        Role: { "Fn::GetAtt": [Match.stringLikeRegexp("Role"), "Arn"] },
        LoggingConfig: { LogGroup: "/flex/frontdoor/sandbox/origin-request" },
      },
    });
    template.hasResource("AWS::Lambda::Version", {
      DeletionPolicy: "Retain",
      UpdateReplacePolicy: "Retain",
    });
  });

  // Lambda@Edge refuses a function with environment variables, a VPC, layers or tracing.
  it("sets nothing Lambda@Edge refuses", () => {
    const { stack } = build();
    const template = Template.fromStack(stack);
    const [resource] = Object.values(
      template.findResources("AWS::Lambda::Function"),
    );

    expect(Object.keys(resource?.Properties as object).sort()).toEqual([
      "Architectures",
      "Code",
      "FunctionName",
      "Handler",
      "LoggingConfig",
      "MemorySize",
      "Role",
      "Runtime",
      "Timeout",
    ]);
  });

  it("creates no log group, so none exists where the function doesn't write", () => {
    Template.fromStack(build().stack).resourceCountIs("AWS::Logs::LogGroup", 0);
  });

  it("deploys the bundle built with the environment's issuers", () => {
    const { app, stack } = build();
    const template = Template.fromStack(stack);
    const [resource] = Object.values(
      template.findResources("AWS::Lambda::Function"),
    );
    // CDK stages the asset in the app's output directory, named by the hash its key carries.
    const key = (resource?.Properties as { Code: { S3Key: string } }).Code
      .S3Key;
    const code = readFileSync(
      path.join(app.outdir, `asset.${key.replace(/\.zip$/, "")}`, "index.js"),
      "utf8",
    );

    expect(code).toBe(
      buildOriginRequestFunction({
        issuers: ISSUERS,
        routes: ROUTES,
        callerTokenAudience: "flex:sandbox:gateways",
        privateKeysTable: "frontdoor-sandbox-caller-token-private-keys",
        sealingPrivateKeysTable: "frontdoor-sandbox-sealing-private-keys",
        pushIdSecret: "frontdoor-sandbox-push-id-secret",
        mockGateways: null,
      }),
    );
  });

  it("has a role of its own that Lambda@Edge can assume, writing logs, reading both kinds of private key and calling domain APIs", () => {
    const { stack } = build();
    const template = Template.fromStack(stack);

    template.resourceCountIs("AWS::IAM::Role", 1);
    template.resourceCountIs("AWS::IAM::Policy", 0);
    template.resourceCountIs("AWS::IAM::ManagedPolicy", 0);
    template.hasResourceProperties("AWS::IAM::Role", {
      RoleName: "frontdoor-sandbox-edge",
      AssumeRolePolicyDocument: {
        Statement: [
          {
            Action: "sts:AssumeRole",
            Effect: "Allow",
            Principal: {
              Service: ["edgelambda.amazonaws.com", "lambda.amazonaws.com"],
            },
          },
        ],
      },
      ManagedPolicyArns: [
        Match.stringLikeRegexp(
          "^arn:[a-z-]+:iam::123456789012:policy/frontdoor-sandbox-origin-request-logs-eu-west-2$",
        ),
      ],
    });
    template.hasResourceProperties("AWS::IAM::Role", {
      Policies: [
        {
          PolicyName: "Edge",
          PolicyDocument: {
            Statement: [
              ...KEY_GRANTS,
              {
                Action: "execute-api:Invoke",
                Effect: "Allow",
                Resource: Match.stringLikeRegexp(
                  "^arn:[a-z-]+:execute-api:eu-west-2:100000000003:\\*$",
                ),
              },
            ],
          },
        },
      ],
    });
    expect(JSON.stringify(template.toJSON())).not.toContain(
      "logs:CreateLogGroup",
    );
  });

  it("can call no API when the environment has no domain accounts, but still reads its keys and the push ID's secret", () => {
    Template.fromStack(build("us-east-1", []).stack).hasResourceProperties(
      "AWS::IAM::Role",
      {
        Policies: [
          {
            PolicyName: "Edge",
            PolicyDocument: { Statement: KEY_GRANTS },
          },
        ],
      },
    );
  });
});
