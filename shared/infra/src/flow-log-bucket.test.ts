import { Match, Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";

import { ACCOUNT, appOf, stackIn } from "../test/helpers.ts";
import { FlowLogBucket } from "./flow-log-bucket.ts";
import { flowLogBucketName } from "./names.ts";

const NAME = flowLogBucketName(ACCOUNT);
const SOURCES = ["200000000001", "200000000002"];

function build(sourceAccounts: readonly string[] = SOURCES, nag = false) {
  const stack = stackIn("eu-west-2", nag);
  new FlowLogBucket(stack, "FlowLogs", { bucketName: NAME, sourceAccounts });
  return stack;
}

const BUCKET = { "Fn::GetAtt": [Match.stringLikeRegexp("^FlowLogs"), "Arn"] };
const DELIVERY = { Service: "delivery.logs.amazonaws.com" };

describe("FlowLogBucket", () => {
  it("passes cdk-nag and the platform's checks", () => {
    expect(() => appOf(build(SOURCES, true)).synth()).not.toThrow();
  });

  // Global, so it ends in the account's ID.
  it("is named for the shared account, within a bucket name's length", () => {
    expect(NAME).toBe(`shared-flow-logs-${ACCOUNT}`);
    expect(NAME.length).toBeLessThanOrEqual(63);
  });

  it("archives logs after a month and deletes them after a year, as log groups are kept, locked until then", () => {
    Template.fromStack(build()).hasResource("AWS::S3::Bucket", {
      DeletionPolicy: "Retain",
      Properties: {
        BucketName: NAME,
        ObjectLockConfiguration: {
          ObjectLockEnabled: "Enabled",
          Rule: { DefaultRetention: { Mode: "COMPLIANCE", Days: 365 } },
        },
        LifecycleConfiguration: {
          Rules: [
            {
              Status: "Enabled",
              Transitions: [
                { StorageClass: "GLACIER_IR", TransitionInDays: 30 },
              ],
              ExpirationInDays: 365,
              NoncurrentVersionExpiration: { NoncurrentDays: 1 },
            },
          ],
        },
      },
    });
  });

  // The account in the key is the one the delivery is for, so no account writes another's logs.
  it.each(SOURCES)(
    "lets log delivery write account %s's logs under that account's prefix alone",
    (account) => {
      Template.fromStack(build()).hasResourceProperties(
        "AWS::S3::BucketPolicy",
        {
          PolicyDocument: {
            Statement: Match.arrayWith([
              {
                Sid: `DeliverFlowLogs${account}`,
                Effect: "Allow",
                Principal: DELIVERY,
                Action: "s3:PutObject",
                Resource: {
                  "Fn::Join": [
                    "",
                    [BUCKET, `/AWSLogs/aws-account-id=${account}/*`],
                  ],
                },
                Condition: {
                  StringEquals: {
                    "s3:x-amz-acl": "bucket-owner-full-control",
                    "aws:SourceAccount": account,
                  },
                  ArnLike: {
                    "aws:SourceArn": `arn:aws:logs:eu-west-2:${account}:*`,
                  },
                },
              },
            ]),
          },
        },
      );
    },
  );

  it("lets log delivery check the bucket for the source accounts, and no other", () => {
    Template.fromStack(build()).hasResourceProperties("AWS::S3::BucketPolicy", {
      PolicyDocument: {
        Statement: Match.arrayWith([
          {
            Sid: "CheckFlowLogDelivery",
            Effect: "Allow",
            Principal: DELIVERY,
            Action: ["s3:GetBucketAcl", "s3:ListBucket"],
            Resource: BUCKET,
            Condition: {
              StringEquals: { "aws:SourceAccount": SOURCES },
              ArnLike: {
                "aws:SourceArn": SOURCES.map(
                  (account) => `arn:aws:logs:eu-west-2:${account}:*`,
                ),
              },
            },
          },
        ]),
      },
    });
  });

  // Every statement that allows anything is one of log delivery's.
  it("allows nothing to anyone but log delivery", () => {
    const [policy] = Object.values(
      Template.fromStack(build()).findResources("AWS::S3::BucketPolicy"),
    ) as {
      Properties: {
        PolicyDocument: {
          Statement: { Effect: string; Principal: unknown }[];
        };
      };
    }[];

    const allowed = policy?.Properties.PolicyDocument.Statement.filter(
      ({ Effect }) => Effect === "Allow",
    );
    expect(allowed).toHaveLength(SOURCES.length + 1);
    for (const statement of allowed ?? []) {
      expect(statement.Principal).toEqual(DELIVERY);
    }
  });

  it("admits no delivery when no account writes to it", () => {
    const [policy] = Object.values(
      Template.fromStack(build([])).findResources("AWS::S3::BucketPolicy"),
    ) as {
      Properties: { PolicyDocument: { Statement: { Effect: string }[] } };
    }[];

    expect(
      policy?.Properties.PolicyDocument.Statement.map(({ Effect }) => Effect),
    ).not.toContain("Allow");
  });
});
