import {
  API_IAM_RULE,
  BUCKET_HTTPS_RULE,
  cdkApp,
  FUNCTION_LOG_GROUP_RULE,
  FUNCTION_URL_IAM_RULE,
  LOG_GROUP_RULE,
} from "@repo/infra-constructs";
import type { App } from "aws-cdk-lib";
import { Stack, Validations } from "aws-cdk-lib";
import { AuthorizationType, CfnMethod } from "aws-cdk-lib/aws-apigateway";
import {
  CfnFunction,
  CfnUrl,
  FunctionUrlAuthType,
} from "aws-cdk-lib/aws-lambda";
import { LogGroup } from "aws-cdk-lib/aws-logs";
import {
  BlockPublicAccess,
  Bucket,
  BucketEncryption,
} from "aws-cdk-lib/aws-s3";
import { Queue } from "aws-cdk-lib/aws-sqs";
import type { Construct } from "constructs";
import { describe, expect, it } from "vitest";

import { FIXTURE_STAGES } from "../test/helpers.ts";
import { buildApp } from "./build-app.ts";
import type { Target } from "./config/utils/select-target.ts";
import { PLATFORM_TAGS } from "./tags.ts";

const [STAGE] = FIXTURE_STAGES;

// The checks and the tags are the app's, whatever stacks it holds, so each test builds the app
// with none of its own stacks, no environment's and not the shared account's, and adds a stack of
// its own to probe. Every stage's synth runs the same checks over the stacks a stage does build.
const NO_STACKS: Target = { environments: [], shared: false };

// A plain queue has two known findings: no dead-letter queue, and plain HTTP allowed.
const PROBE_FINDINGS = ["AwsSolutions-SQS3", "AwsSolutions-SQS4"];

function appWithProbe(): { app: App; stack: Stack; queue: Queue } {
  const app = cdkApp();
  buildApp(app, STAGE, NO_STACKS);
  const stack = new Stack(app, "probe");
  return { app, stack, queue: new Queue(stack, "Queue") };
}

function acknowledge(
  scope: Construct,
  ids: readonly string[] = PROBE_FINDINGS,
): void {
  for (const id of ids) {
    Validations.of(scope).acknowledge({ id, reason: "Test probe only." });
  }
}

describe("buildApp", () => {
  describe("tags", () => {
    it("tags each stack with the platform's tags, its stage and the mark of a stack the app owns", () => {
      const { app, queue } = appWithProbe();
      acknowledge(queue);

      expect(app.synth().getStackByName("probe").tags).toEqual({
        ...PLATFORM_TAGS,
        Stage: STAGE.name,
        "flex:managed-by": "flex-platform",
      });
    });

    it("keeps a value a stack sets itself", () => {
      const app = cdkApp();
      buildApp(app, STAGE, NO_STACKS);
      const stack = new Stack(app, "probe", {
        tags: { Owner: "a-domain-team" },
      });
      acknowledge(new Queue(stack, "Queue"));

      expect(app.synth().getStackByName("probe").tags).toMatchObject({
        Owner: "a-domain-team",
        ResourceOwner: PLATFORM_TAGS.ResourceOwner,
      });
    });
  });

  describe("cdk-nag", () => {
    it("fails synth on a finding", () => {
      const { app } = appWithProbe();

      expect(() => app.synth()).toThrow(/AwsSolutions/);
    });

    it("fails synth while any finding is unacknowledged", () => {
      const { app, queue } = appWithProbe();
      acknowledge(queue, ["AwsSolutions-SQS3"]);

      expect(() => app.synth()).toThrow(/AwsSolutions-SQS4/);
    });

    it("passes synth once each finding is acknowledged on the resource", () => {
      const { app, queue } = appWithProbe();
      acknowledge(queue);

      expect(() => app.synth()).not.toThrow();
    });

    it("passes synth once each finding is acknowledged on the stack", () => {
      const { app, stack } = appWithProbe();
      acknowledge(stack);

      expect(() => app.synth()).not.toThrow();
    });
  });

  describe("the platform's checks", () => {
    // One resource of each kind a rule refuses, with nothing else at fault: cdk-nag's own findings
    // on it are acknowledged.
    const REFUSED: readonly [
      what: string,
      rule: string,
      build: (stack: Stack, id: string) => Construct,
    ][] = [
      [
        "a log group not made by PlatformLogGroup",
        LOG_GROUP_RULE,
        (stack, id) => new LogGroup(stack, id),
      ],
      [
        "a function that names no log group",
        FUNCTION_LOG_GROUP_RULE,
        (stack, id) =>
          new CfnFunction(stack, id, {
            role: "arn:aws:iam::100000000001:role/example",
            runtime: "nodejs26.x",
            handler: "index.handler",
            code: { zipFile: "exports.handler = async () => ({});" },
          }),
      ],
      [
        "a bucket not made by PlatformBucket",
        BUCKET_HTTPS_RULE,
        (stack, id) => {
          const bucket = new Bucket(stack, id, {
            blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
            encryption: BucketEncryption.S3_MANAGED,
          });
          acknowledge(bucket, ["AwsSolutions-S1", "AwsSolutions-S10"]);
          return bucket;
        },
      ],
      [
        "an API Gateway method cdk-nag accepts, authorised other than by IAM",
        API_IAM_RULE,
        (stack, id) => {
          const method = new CfnMethod(stack, id, {
            restApiId: "api",
            resourceId: id,
            httpMethod: "GET",
            authorizationType: AuthorizationType.CUSTOM,
            authorizerId: "authorizer",
          });
          // cdk-nag asks only for a Cognito authoriser here; it already refuses a method with none.
          acknowledge(method, ["AwsSolutions-COG4"]);
          return method;
        },
      ],
      [
        "a function URL anyone may call",
        FUNCTION_URL_IAM_RULE,
        (stack, id) =>
          new CfnUrl(stack, id, {
            targetFunctionArn: "example-function",
            authType: FunctionUrlAuthType.NONE,
          }),
      ],
    ];

    it.each(REFUSED)("fail synth on %s", (_what, rule, build) => {
      const { app, stack, queue } = appWithProbe();
      acknowledge(queue);
      build(stack, "Refused");

      expect(() => app.synth()).toThrow(rule);
    });

    // CDK decides again whether a check passed once any of its findings is acknowledged.
    it.each(REFUSED)(
      "fail synth on %s, though another is acknowledged",
      (_what, rule, build) => {
        const { app, stack, queue } = appWithProbe();
        acknowledge(queue);
        acknowledge(build(stack, "Accepted"), [`${rule}::${rule}`]);
        build(stack, "Refused");

        expect(() => app.synth()).toThrow(rule);
      },
    );

    it.each(REFUSED)(
      "pass synth on %s once it is acknowledged",
      (_what, rule, build) => {
        const { app, stack, queue } = appWithProbe();
        acknowledge(queue);
        acknowledge(build(stack, "Accepted"), [`${rule}::${rule}`]);

        expect(() => app.synth()).not.toThrow();
      },
    );
  });
});
