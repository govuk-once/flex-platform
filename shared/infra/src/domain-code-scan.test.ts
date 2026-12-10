import { Match, Template } from "aws-cdk-lib/assertions";
import { Bucket } from "aws-cdk-lib/aws-s3";
import { describe, expect, it } from "vitest";

import { ACCOUNT, appOf, stackIn } from "../test/helpers.ts";
import { DomainCodeBucket } from "./domain-code-bucket.ts";
import { DomainCodeScan } from "./domain-code-scan.ts";
import { domainCodeBucketName } from "./names.ts";

const NAME = domainCodeBucketName(ACCOUNT);
const BUCKET = `arn:aws:s3:::${NAME}`;
const MANAGED_RULES = `arn:aws:events:eu-west-2:${ACCOUNT}:rule/DO-NOT-DELETE-AmazonGuardDutyMalwareProtectionS3*`;
const LOG_GROUP = `arn:aws:logs:eu-west-2:${ACCOUNT}:log-group:/flex/shared/domain-code-scan`;

function build(nag = false) {
  const stack = stackIn("eu-west-2", nag);
  const { bucket } = new DomainCodeBucket(stack, "Code", {
    bucketName: NAME,
    writerRoleArn: `arn:aws:iam::${ACCOUNT}:role/shared-ci`,
    scannerRoleArn: `arn:aws:iam::${ACCOUNT}:role/shared-domain-code-scan`,
    readers: [],
  });
  new DomainCodeScan(stack, "CodeScan", { bucketName: NAME, bucket });
  return stack;
}

describe("DomainCodeScan", () => {
  it("passes cdk-nag and the platform's log group check", () => {
    expect(() => appOf(build(true)).synth()).not.toThrow();
  });

  // Tagging on, since the tag is what the bucket's policy and the release worker read. The whole
  // bucket, so no key is left unscanned.
  it("scans every object in the code bucket and tags each with what it found", () => {
    const template = Template.fromStack(build());

    template.hasResourceProperties("AWS::GuardDuty::MalwareProtectionPlan", {
      Role: { "Fn::GetAtt": [Match.stringLikeRegexp("^CodeScanRole"), "Arn"] },
      ProtectedResource: {
        S3Bucket: { BucketName: NAME, ObjectPrefixes: Match.absent() },
      },
      Actions: { Tagging: { Status: "ENABLED" } },
    });
  });

  // GuardDuty checks its access as the plan is made, so the plan waits for what gives it.
  it("is made once its role and the bucket's policy are", () => {
    const template = Template.fromStack(build());
    const [policyId] = Object.keys(
      template.findResources("AWS::S3::BucketPolicy"),
    );

    template.hasResource("AWS::GuardDuty::MalwareProtectionPlan", {
      DependsOn: [policyId],
    });
  });

  it("scans as a role of a fixed name, which only GuardDuty's malware protection may assume", () => {
    const template = Template.fromStack(build());

    template.hasResourceProperties("AWS::IAM::Role", {
      RoleName: "shared-domain-code-scan",
      AssumeRolePolicyDocument: {
        Statement: [
          {
            Effect: "Allow",
            Principal: {
              Service: "malware-protection-plan.guardduty.amazonaws.com",
            },
            Action: "sts:AssumeRole",
          },
        ],
      },
      ManagedPolicyArns: Match.absent(),
    });
    template.resourceCountIs("AWS::IAM::Policy", 0);
  });

  // What AWS's guide to the role lists, with no KMS key: the bucket is encrypted by S3's own.
  it("lets the role do what a scan needs, in the code bucket and on GuardDuty's own rule, and nothing else", () => {
    const template = Template.fromStack(build());

    template.hasResourceProperties("AWS::IAM::Role", {
      Policies: [
        {
          PolicyName: "Scan",
          PolicyDocument: {
            Version: "2012-10-17",
            Statement: [
              {
                Effect: "Allow",
                Action: [
                  "events:DeleteRule",
                  "events:PutRule",
                  "events:PutTargets",
                  "events:RemoveTargets",
                ],
                Resource: MANAGED_RULES,
                Condition: {
                  StringLike: {
                    "events:ManagedBy":
                      "malware-protection-plan.guardduty.amazonaws.com",
                  },
                },
              },
              {
                Effect: "Allow",
                Action: ["events:DescribeRule", "events:ListTargetsByRule"],
                Resource: MANAGED_RULES,
              },
              {
                Effect: "Allow",
                Action: [
                  "s3:GetBucketNotification",
                  "s3:ListBucket",
                  "s3:PutBucketNotification",
                ],
                Resource: BUCKET,
              },
              {
                Effect: "Allow",
                Action: "s3:PutObject",
                Resource: `${BUCKET}/malware-protection-resource-validation-object`,
              },
              {
                Effect: "Allow",
                Action: [
                  "s3:GetObject",
                  "s3:GetObjectTagging",
                  "s3:GetObjectVersion",
                  "s3:GetObjectVersionTagging",
                  "s3:PutObjectTagging",
                  "s3:PutObjectVersionTagging",
                ],
                Resource: `${BUCKET}/*`,
              },
            ],
          },
        },
      ],
    });
  });

  it("refuses a bucket with no policy for the plan to wait for", () => {
    const stack = stackIn("eu-west-2");
    const bucket = new Bucket(stack, "Bare");

    expect(
      () => new DomainCodeScan(stack, "CodeScan", { bucketName: NAME, bucket }),
    ).toThrow("the code bucket has no policy");
  });

  // Every log is in a group the platform made. EventBridge writes as itself, so the group's own
  // policy admits it, and no function is made to write that policy.
  it("keeps every event of GuardDuty's malware protection in a log group of the platform's, with no function", () => {
    const template = Template.fromStack(build());

    template.hasResource("AWS::Logs::LogGroup", {
      DeletionPolicy: "Retain",
      Properties: {
        LogGroupName: "/flex/shared/domain-code-scan",
        RetentionInDays: 365,
      },
    });
    template.hasResourceProperties("AWS::Events::Rule", {
      Name: "shared-domain-code-scan",
      EventPattern: {
        source: ["aws.guardduty"],
        "detail-type": [{ prefix: "GuardDuty Malware Protection" }],
      },
      State: "ENABLED",
      Targets: [{ Arn: LOG_GROUP, Id: Match.anyValue() }],
    });
    template.resourceCountIs("AWS::Events::Rule", 1);
    template.resourceCountIs("AWS::Lambda::Function", 0);
  });

  it("lets EventBridge, and nothing else, write to that log group", () => {
    const template = Template.fromStack(build());
    const [policy] = Object.values(
      template.findResources("AWS::Logs::ResourcePolicy"),
    );
    const { PolicyDocument } = policy?.Properties as { PolicyDocument: string };

    template.resourceCountIs("AWS::Logs::ResourcePolicy", 1);
    expect(JSON.parse(PolicyDocument)).toEqual({
      Version: "2012-10-17",
      Statement: [
        {
          Effect: "Allow",
          Principal: {
            Service: ["events.amazonaws.com", "delivery.logs.amazonaws.com"],
          },
          Action: ["logs:CreateLogStream", "logs:PutLogEvents"],
          Resource: `${LOG_GROUP}:*`,
        },
      ],
    });
  });

  it.each([
    [
      "a scan result that isn't clean",
      "shared-release-scan-flagged",
      '{ ($.detail.scanResultDetails.scanResultStatus = "*") && ($.detail.scanResultDetails.scanResultStatus != "NO_THREATS_FOUND") }',
    ],
    [
      "a plan in warning or error, or a result that couldn't be tagged",
      "shared-release-scan-failing",
      '{ ($.detail.resourceStatus = "WARNING") || ($.detail.resourceStatus = "ERROR") || ($.detail-type = "GuardDuty Malware Protection Post Scan Action Failed") }',
    ],
  ])("alarms on %s, with no action yet", (_, name, pattern) => {
    const template = Template.fromStack(build());

    template.hasResourceProperties("AWS::Logs::MetricFilter", {
      FilterPattern: pattern,
      LogGroupName: { Ref: Match.stringLikeRegexp("^CodeScanEvents") },
      MetricTransformations: [
        {
          MetricNamespace: "flex/shared/release",
          MetricName: name,
          MetricValue: "1",
        },
      ],
    });
    template.hasResourceProperties("AWS::CloudWatch::Alarm", {
      AlarmName: name,
      MetricName: name,
      Namespace: "flex/shared/release",
      Statistic: "Sum",
      Period: 300,
      Threshold: 1,
      EvaluationPeriods: 1,
      TreatMissingData: "notBreaching",
      AlarmActions: Match.absent(),
    });
  });
});
