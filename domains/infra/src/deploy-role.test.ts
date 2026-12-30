import { App } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { assert, describe, expect, it } from "vitest";

import { ACCOUNT, stackIn } from "../test/helpers.ts";
import { DeployRole } from "./deploy-role.ts";

const SUBNETS_PARAMETER = "/flex/network/sandbox/isolated-subnet-ids";
const SECURITY_GROUP_PARAMETER = "/flex/network/sandbox/security-group/domain";

const SHARED_ACCOUNT = "300000000001";

const BUNDLES = `arn:aws:s3:::shared-domain-code-${SHARED_ACCOUNT}/domain-a/bundle/*.zip`;

function build(nag = false) {
  const stack = stackIn("eu-west-2", nag);
  new DeployRole(stack, "Deploy", {
    environment: "sandbox",
    domain: "domain-a",
    gatewayFunctions: "gateway-sandbox-*",
    subnetIdsParameterName: SUBNETS_PARAMETER,
    securityGroupIdParameterName: SECURITY_GROUP_PARAMETER,
    releaseRole: { account: SHARED_ACCOUNT, name: "shared-release-worker" },
    bundles: BUNDLES,
  });
  const app = stack.node.root;
  assert.instanceOf(app, App);
  return { app, stack };
}

// The template parameter CDK adds to read an SSM parameter at deploy.
function parameterReading(template: Template, name: string): { Ref: string } {
  const parameters = template.toJSON().Parameters as Record<
    string,
    { Type: string; Default: string }
  >;
  const id = Object.keys(parameters).find(
    (key) => parameters[key]?.Default === name,
  );
  if (id === undefined) {
    throw new Error(`nothing reads ${name}`);
  }
  return { Ref: id };
}

const DOMAIN_FUNCTION = `arn:aws:lambda:eu-west-2:${ACCOUNT}:function:domain-sandbox-domain-a`;

const DOMAIN_FUNCTIONS = [DOMAIN_FUNCTION, `${DOMAIN_FUNCTION}:*`];

const PLACED = ["lambda:CreateFunction", "lambda:UpdateFunctionConfiguration"];

function placement(Condition: unknown) {
  return {
    Action: PLACED,
    Condition,
    Effect: "Deny",
    Resource: DOMAIN_FUNCTIONS,
  };
}

describe("DeployRole", () => {
  it("has no unacknowledged cdk-nag finding", () => {
    expect(() => build(true).app.synth()).not.toThrow();
  });

  it("is assumed only by the stage's release worker, with a fixed name", () => {
    Template.fromStack(build().stack).hasResourceProperties("AWS::IAM::Role", {
      RoleName: "domain-sandbox-domain-a-deploy",
      AssumeRolePolicyDocument: Match.exact({
        Statement: [
          {
            Action: "sts:AssumeRole",
            Effect: "Allow",
            Principal: { AWS: `arn:aws:iam::${SHARED_ACCOUNT}:root` },
            Condition: {
              ArnEquals: {
                "aws:PrincipalArn": `arn:aws:iam::${SHARED_ACCOUNT}:role/shared-release-worker`,
              },
            },
          },
        ],
        Version: "2012-10-17",
      }),
    });
  });

  it("reads its placement from SSM at deploy, as the parameters' types", () => {
    const parameters = Template.fromStack(build().stack).toJSON()
      .Parameters as Record<string, { Type: string; Default: string }>;
    const reads = Object.fromEntries(
      Object.values(parameters)
        .filter(({ Default }) => Default.startsWith("/flex/"))
        .map(({ Type, Default }) => [Default, Type]),
    );

    expect(reads).toEqual({
      [SUBNETS_PARAMETER]: "AWS::SSM::Parameter::Value<List<String>>",
      [SECURITY_GROUP_PARAMETER]: "AWS::SSM::Parameter::Value<String>",
    });
  });

  it("may release its domain's function, read its own domain's bundles and its placement, pass that domain's execution role to Lambda, never touch a gateway, and place every function as the parameters it reads say", () => {
    const { stack } = build();
    const template = Template.fromStack(stack);
    const subnets = parameterReading(template, SUBNETS_PARAMETER);
    const securityGroup = parameterReading(template, SECURITY_GROUP_PARAMETER);

    template.hasResourceProperties("AWS::IAM::Role", {
      Policies: Match.exact([
        {
          PolicyName: "Deploy",
          PolicyDocument: {
            Statement: [
              {
                Action: [
                  "lambda:CreateAlias",
                  "lambda:CreateFunction",
                  "lambda:GetAlias",
                  "lambda:GetFunction",
                  "lambda:GetFunctionConfiguration",
                  "lambda:PublishVersion",
                  "lambda:UpdateAlias",
                  "lambda:UpdateFunctionCode",
                  "lambda:UpdateFunctionConfiguration",
                ],
                Effect: "Allow",
                Resource: DOMAIN_FUNCTIONS,
              },
              {
                Action: [
                  "ec2:DescribeSecurityGroups",
                  "ec2:DescribeSubnets",
                  "ec2:DescribeVpcs",
                  "ec2:GetSecurityGroupsForVpc",
                ],
                Effect: "Allow",
                Resource: "*",
              },
              {
                Action: ["ssm:GetParameter", "ssm:GetParameters"],
                Effect: "Allow",
                Resource: [
                  `arn:aws:ssm:eu-west-2:${ACCOUNT}:parameter${SUBNETS_PARAMETER}`,
                  `arn:aws:ssm:eu-west-2:${ACCOUNT}:parameter${SECURITY_GROUP_PARAMETER}`,
                ],
              },
              {
                Action: ["s3:GetObject", "s3:GetObjectVersion"],
                Condition: {
                  StringEquals: { "aws:ResourceAccount": SHARED_ACCOUNT },
                },
                Effect: "Allow",
                Resource: BUNDLES,
              },
              {
                Action: "iam:PassRole",
                Condition: {
                  StringEquals: {
                    "iam:PassedToService": "lambda.amazonaws.com",
                  },
                },
                Effect: "Allow",
                Resource: `arn:aws:iam::${ACCOUNT}:role/domain-sandbox-domain-a-execution`,
              },
              {
                Action: "lambda:*",
                Effect: "Deny",
                Resource: `arn:aws:lambda:eu-west-2:${ACCOUNT}:function:gateway-sandbox-*`,
              },
              placement({ Null: { "lambda:VpcIds": "true" } }),
              placement({
                "ForAnyValue:StringNotEquals": { "lambda:SubnetIds": subnets },
              }),
              placement({
                "ForAnyValue:StringNotEquals": {
                  "lambda:SecurityGroupIds": [securityGroup],
                },
              }),
            ],
            Version: "2012-10-17",
          },
        },
      ]),
    });
  });
});
