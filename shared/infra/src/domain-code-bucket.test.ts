import { Match, Template } from "aws-cdk-lib/assertions";
import { assert, describe, expect, it } from "vitest";

import { ACCOUNT, appOf, stackIn } from "../test/helpers.ts";
import { DomainCodeBucket } from "./domain-code-bucket.ts";
import { domainCodeBucketName } from "./names.ts";

const NAME = domainCodeBucketName(ACCOUNT);
const WRITER = `arn:aws:iam::${ACCOUNT}:role/shared-ci`;
const SCANNER = `arn:aws:iam::${ACCOUNT}:role/shared-domain-code-scan`;

function build(nag = false) {
  const stack = stackIn("eu-west-2", nag);
  new DomainCodeBucket(stack, "Code", {
    bucketName: NAME,
    writerRoleArn: WRITER,
    scannerRoleArn: SCANNER,
    readers: ["200000000001", "200000000002"].map((account) => ({
      account,
      functionNames: "domain-development-*",
      deployRoleNames: "domain-development-*-deploy",
    })),
  });
  return stack;
}

const OBJECTS = {
  "Fn::Join": ["", [{ "Fn::GetAtt": [Match.anyValue(), "Arn"] }, "/*"]],
};

// The one key GuardDuty writes its test object to.
const TEST_OBJECT = {
  "Fn::Join": [
    "",
    [
      { "Fn::GetAtt": [Match.anyValue(), "Arn"] },
      "/malware-protection-resource-validation-object",
    ],
  ],
};

describe("DomainCodeBucket", () => {
  it("passes cdk-nag and the platform's checks", () => {
    expect(() => appOf(build(true)).synth()).not.toThrow();
  });

  // Global, so it ends in the account's ID.
  it("is named for the shared account, within a bucket name's length", () => {
    expect(NAME).toBe(`shared-domain-code-${ACCOUNT}`);
    expect(NAME.length).toBeLessThanOrEqual(63);
  });

  it("is a bucket of the platform's: private, encrypted, versioned and retained", () => {
    const template = Template.fromStack(build());

    template.hasResource("AWS::S3::Bucket", {
      DeletionPolicy: "Retain",
      Properties: {
        BucketName: NAME,
        VersioningConfiguration: { Status: "Enabled" },
        PublicAccessBlockConfiguration: {
          BlockPublicAcls: true,
          BlockPublicPolicy: true,
          IgnorePublicAcls: true,
          RestrictPublicBuckets: true,
        },
        BucketEncryption: Match.anyValue(),
      },
    });
  });

  // A bundle's key is its hash only because the pipeline API signs each upload with that
  // checksum, so nothing it didn't sign may write a key first.
  // Every key but GuardDuty's test object's, which the next test holds to GuardDuty's role.
  it("refuses a write from any role but the pipeline API's", () => {
    const template = Template.fromStack(build());

    template.hasResourceProperties("AWS::S3::BucketPolicy", {
      PolicyDocument: {
        Statement: Match.arrayWith([
          {
            Sid: "DenyWritesButThePipelineApi",
            Effect: "Deny",
            Principal: { AWS: "*" },
            Action: "s3:PutObject",
            NotResource: TEST_OBJECT,
            Condition: { ArnNotEquals: { "aws:PrincipalArn": WRITER } },
          },
        ]),
      },
    });
  });

  // GuardDuty puts a test object in the bucket to check it can reach it. Its role isn't the
  // pipeline API's, so the refusal above holds it to this one key.
  it("refuses a write of GuardDuty's test object from any role but GuardDuty's", () => {
    const template = Template.fromStack(build());

    template.hasResourceProperties("AWS::S3::BucketPolicy", {
      PolicyDocument: {
        Statement: Match.arrayWith([
          {
            Sid: "DenyWritingTheTestObjectButGuardDuty",
            Effect: "Deny",
            Principal: { AWS: "*" },
            Action: "s3:PutObject",
            Resource: TEST_OBJECT,
            Condition: { ArnNotEquals: { "aws:PrincipalArn": SCANNER } },
          },
        ]),
      },
    });
  });

  // A release names a bundle by its key, so the object under a key must stay the one uploaded.
  it("refuses, from anyone, a write that doesn't say to write only where there is no object", () => {
    const template = Template.fromStack(build());

    template.hasResourceProperties("AWS::S3::BucketPolicy", {
      PolicyDocument: {
        Statement: Match.arrayWith([
          {
            Sid: "DenyReplacingABundle",
            Effect: "Deny",
            Principal: { AWS: "*" },
            Action: "s3:PutObject",
            NotResource: TEST_OBJECT,
            Condition: { Null: { "s3:if-none-match": "true" } },
          },
        ]),
      },
    });
  });

  // The tag is what says a bundle is clean, so it is GuardDuty's alone to write. S3 asks for
  // `s3:PutObjectTagging` of an upload that brings tags, so this refuses that too.
  it("refuses adding or replacing an object's tags from any role but GuardDuty's", () => {
    const template = Template.fromStack(build());

    template.hasResourceProperties("AWS::S3::BucketPolicy", {
      PolicyDocument: {
        Statement: Match.arrayWith([
          {
            Sid: "DenyTaggingButGuardDuty",
            Effect: "Deny",
            Principal: { AWS: "*" },
            Action: ["s3:PutObjectTagging", "s3:PutObjectVersionTagging"],
            Resource: OBJECTS,
            Condition: { ArnNotEquals: { "aws:PrincipalArn": SCANNER } },
          },
        ]),
      },
    });
  });

  // A function already runs a bundle tagged clean. A scan asked for later can't take the bundle
  // from it: the tag stays, and what the scan found is in GuardDuty's event. A scan that finds the
  // bundle clean again still writes its tag.
  it("refuses, from anyone, GuardDuty's role included, replacing a clean tag with anything else", () => {
    const template = Template.fromStack(build());

    template.hasResourceProperties("AWS::S3::BucketPolicy", {
      PolicyDocument: {
        Statement: Match.arrayWith([
          {
            Sid: "DenyUnmarkingACleanBundle",
            Effect: "Deny",
            Principal: { AWS: "*" },
            Action: ["s3:PutObjectTagging", "s3:PutObjectVersionTagging"],
            NotResource: TEST_OBJECT,
            Condition: {
              StringEquals: {
                "s3:ExistingObjectTag/GuardDutyMalwareScanStatus":
                  "NO_THREATS_FOUND",
              },
              StringNotEquals: {
                "s3:RequestObjectTag/GuardDutyMalwareScanStatus":
                  "NO_THREATS_FOUND",
              },
            },
          },
        ]),
      },
    });
  });

  it("refuses, from anyone, GuardDuty's role included, removing an object's tags", () => {
    const template = Template.fromStack(build());

    template.hasResourceProperties("AWS::S3::BucketPolicy", {
      PolicyDocument: {
        Statement: Match.arrayWith([
          {
            Sid: "DenyRemovingTags",
            Effect: "Deny",
            Principal: { AWS: "*" },
            Action: ["s3:DeleteObjectTagging", "s3:DeleteObjectVersionTagging"],
            Resource: OBJECTS,
          },
        ]),
      },
    });
  });

  // `StringNotEquals` is true where the object has no such tag, so one not yet scanned is
  // refused too. `ArnNotEquals` is true of a principal with no ARN, such as Lambda's service, so
  // every reader the policy grants is held to this.
  it("refuses a read of an object GuardDuty hasn't tagged clean, by version or not, from any role but GuardDuty's", () => {
    const template = Template.fromStack(build());

    template.hasResourceProperties("AWS::S3::BucketPolicy", {
      PolicyDocument: {
        Statement: Match.arrayWith([
          {
            Sid: "DenyReadsUnlessScannedClean",
            Effect: "Deny",
            Principal: { AWS: "*" },
            Action: ["s3:GetObject", "s3:GetObjectVersion"],
            Resource: OBJECTS,
            Condition: {
              StringNotEquals: {
                "s3:ExistingObjectTag/GuardDutyMalwareScanStatus":
                  "NO_THREATS_FOUND",
              },
              ArnNotEquals: { "aws:PrincipalArn": SCANNER },
            },
          },
        ]),
      },
    });
  });

  // GuardDuty's role is exempt from three refusals, and from no other: it may not delete, write
  // a bundle's key, or change the lifecycle rules.
  it("names GuardDuty's role in the three refusals it is exempt from, and nowhere else", () => {
    const template = Template.fromStack(build());
    const [policy] = Object.values(
      template.findResources("AWS::S3::BucketPolicy"),
    );
    const statements = (
      policy?.Properties as {
        PolicyDocument: { Statement: { Sid?: string }[] };
      }
    ).PolicyDocument.Statement;

    expect(
      statements
        .filter((statement) => JSON.stringify(statement).includes(SCANNER))
        .map(({ Sid }) => Sid),
    ).toEqual([
      "DenyWritingTheTestObjectButGuardDuty",
      "DenyTaggingButGuardDuty",
      "DenyReadsUnlessScannedClean",
    ]);
  });

  // GuardDuty hears of each upload through EventBridge. In the template, so no deploy turns off
  // what GuardDuty turned on, and with no function of CDK's to set it.
  it("sends the bucket's events to EventBridge, by the bucket's own configuration", () => {
    const template = Template.fromStack(build());

    template.hasResourceProperties("AWS::S3::Bucket", {
      NotificationConfiguration: {
        EventBridgeConfiguration: { EventBridgeEnabled: true },
      },
    });
    template.resourceCountIs("AWS::Lambda::Function", 0);
    template.resourceCountIs("Custom::S3BucketNotifications", 0);
  });

  // S3 holds a presigned address to the expiry it carries, which the pipeline API chooses. This
  // holds it to five minutes whatever the API signs.
  it("refuses, from anyone, a presigned request signed more than five minutes ago", () => {
    const built = Template.fromStack(build());
    const [bucketId] = Object.keys(built.findResources("AWS::S3::Bucket"));
    assert(bucketId !== undefined);

    built.hasResourceProperties("AWS::S3::BucketPolicy", {
      PolicyDocument: {
        Statement: Match.arrayWith([
          {
            Sid: "DenyStaleSignedAddresses",
            Effect: "Deny",
            Principal: { AWS: "*" },
            Action: "s3:*",
            Resource: [{ "Fn::GetAtt": [bucketId, "Arn"] }, OBJECTS],
            Condition: {
              StringEquals: { "s3:authType": "REST-QUERY-STRING" },
              NumericGreaterThan: { "s3:signatureAge": "300000" },
            },
          },
        ]),
      },
    });
  });

  it("refuses, from anyone, an object, a tag or a delete replicated from another bucket", () => {
    const template = Template.fromStack(build());

    template.hasResourceProperties("AWS::S3::BucketPolicy", {
      PolicyDocument: {
        Statement: Match.arrayWith([
          {
            Sid: "DenyReplicatingIntoTheBucket",
            Effect: "Deny",
            Principal: { AWS: "*" },
            Action: [
              "s3:ReplicateDelete",
              "s3:ReplicateObject",
              "s3:ReplicateTags",
            ],
            Resource: OBJECTS,
          },
        ]),
      },
    });
  });

  it("refuses, from anyone, to delete an object or a version of one", () => {
    const template = Template.fromStack(build());

    template.hasResourceProperties("AWS::S3::BucketPolicy", {
      PolicyDocument: {
        Statement: Match.arrayWith([
          {
            Sid: "DenyDeletingABundle",
            Effect: "Deny",
            Principal: { AWS: "*" },
            Action: ["s3:DeleteObject", "s3:DeleteObjectVersion"],
            Resource: OBJECTS,
          },
        ]),
      },
    });
  });

  // A lifecycle rule that expires objects removes them without a delete request, so the
  // refusal above never sees it. The action is the bucket's, so the resource is the bucket.
  it("refuses, from anyone, a change to the bucket's lifecycle rules, and has none", () => {
    const built = Template.fromStack(build());
    const [bucketId] = Object.keys(built.findResources("AWS::S3::Bucket"));
    assert(bucketId !== undefined);

    built.hasResourceProperties("AWS::S3::BucketPolicy", {
      PolicyDocument: {
        Statement: Match.arrayWith([
          {
            Sid: "DenyExpiringBundles",
            Effect: "Deny",
            Principal: { AWS: "*" },
            Action: "s3:PutLifecycleConfiguration",
            Resource: { "Fn::GetAtt": [bucketId, "Arn"] },
          },
        ]),
      },
    });
    built.hasResourceProperties("AWS::S3::Bucket", {
      LifecycleConfiguration: Match.absent(),
    });
  });

  // Lambda reads a function's code from the bucket, for as long as the function has it.
  it("lets Lambda read bundles, by version, for domain functions in the accounts it names alone", () => {
    const template = Template.fromStack(build());

    for (const account of ["200000000001", "200000000002"]) {
      template.hasResourceProperties("AWS::S3::BucketPolicy", {
        PolicyDocument: {
          Statement: Match.arrayWith([
            {
              Sid: Match.stringLikeRegexp("^LambdaReadsBundles"),
              Effect: "Allow",
              Principal: { Service: "lambda.amazonaws.com" },
              Action: ["s3:GetObject", "s3:GetObjectVersion"],
              Resource: {
                "Fn::Join": [
                  "",
                  [
                    { "Fn::GetAtt": [Match.anyValue(), "Arn"] },
                    "/*/bundle/*.zip",
                  ],
                ],
              },
              Condition: {
                StringEquals: { "aws:SourceAccount": account },
                ArnLike: {
                  "aws:SourceArn": `arn:aws:lambda:eu-west-2:${account}:function:domain-development-*`,
                },
              },
            },
          ]),
        },
      });
    }
  });

  // Lambda reads the code a function is created or updated from as the caller. One statement for
  // every account, so the policy grows with the accounts and never with the domains.
  it("lets the deploy roles in the accounts it names read bundles, by version, in one statement", () => {
    const template = Template.fromStack(build());

    template.hasResourceProperties("AWS::S3::BucketPolicy", {
      PolicyDocument: {
        Statement: Match.arrayWith([
          {
            Sid: "DeployRolesReadBundles",
            Effect: "Allow",
            Principal: {
              AWS: [
                "arn:aws:iam::200000000001:root",
                "arn:aws:iam::200000000002:root",
              ],
            },
            Action: ["s3:GetObject", "s3:GetObjectVersion"],
            Resource: {
              "Fn::Join": [
                "",
                [
                  { "Fn::GetAtt": [Match.anyValue(), "Arn"] },
                  "/*/bundle/*.zip",
                ],
              ],
            },
            Condition: {
              ArnLike: {
                "aws:PrincipalArn": [
                  "arn:aws:iam::200000000001:role/domain-development-*-deploy",
                  "arn:aws:iam::200000000002:role/domain-development-*-deploy",
                ],
              },
            },
          },
        ]),
      },
    });
  });

  it("grants nothing else: every other statement of its policy is a refusal", () => {
    const template = Template.fromStack(build());
    const [policy] = Object.values(
      template.findResources("AWS::S3::BucketPolicy"),
    );
    const statements = (
      policy?.Properties as {
        PolicyDocument: { Statement: { Effect: string; Sid?: string }[] };
      }
    ).PolicyDocument.Statement;
    const allowed = statements.filter(({ Effect }) => Effect === "Allow");

    expect(statements.length).toBeGreaterThanOrEqual(12);
    expect(allowed.map(({ Sid }) => Sid)).toEqual([
      "LambdaReadsBundles0",
      "LambdaReadsBundles1",
      "DeployRolesReadBundles",
    ]);
  });
});
