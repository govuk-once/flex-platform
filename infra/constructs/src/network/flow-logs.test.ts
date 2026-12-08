import { Match, Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";

import { ACCOUNT, buildNetwork, FLOW_LOG_BUCKET } from "../../test/network.ts";
import { flowLogKeyPrefix } from "./flow-logs.ts";

describe("FlowLogs", () => {
  it("logs every flow in the VPC to the stage's bucket, by name, in hourly partitions", () => {
    Template.fromStack(buildNetwork().stack).hasResourceProperties(
      "AWS::EC2::FlowLog",
      {
        ResourceType: "VPC",
        ResourceId: { Ref: Match.stringLikeRegexp("^NetworkVpc") },
        TrafficType: "ALL",
        LogDestinationType: "s3",
        LogDestination: `arn:aws:s3:::${FLOW_LOG_BUCKET}`,
        DestinationOptions: {
          fileFormat: "plain-text",
          hiveCompatiblePartitions: true,
          perHourPartition: true,
        },
      },
    );
  });

  // The bucket is the shared account's, and so is its policy.
  it("creates no bucket, and no policy for one", () => {
    const template = Template.fromStack(buildNetwork().stack);

    template.resourceCountIs("AWS::S3::Bucket", 0);
    template.resourceCountIs("AWS::S3::BucketPolicy", 0);
  });

  // The bucket's policy admits an account by this prefix, so it is the one S3 writes under.
  it("names the prefix S3 writes an account's logs under, with Hive-style partitions", () => {
    expect(flowLogKeyPrefix(ACCOUNT)).toBe(
      `AWSLogs/aws-account-id=${ACCOUNT}/`,
    );
  });

  it("sends the rejected flows alone to a log group of the platform's, for an alarm to count", () => {
    const template = Template.fromStack(buildNetwork().stack);

    template.hasResourceProperties("AWS::Logs::LogGroup", {
      LogGroupName: "/flex/network/sandbox/rejected-flows",
    });
    template.hasResourceProperties("AWS::EC2::FlowLog", {
      ResourceType: "VPC",
      ResourceId: { Ref: Match.stringLikeRegexp("^NetworkVpc") },
      TrafficType: "REJECT",
      LogDestinationType: "cloud-watch-logs",
      LogGroupName: { Ref: Match.stringLikeRegexp("^FlowLogsRejected") },
      DeliverLogsPermissionArn: {
        "Fn::GetAtt": [
          Match.stringLikeRegexp("^FlowLogsRejectedDelivery"),
          "Arn",
        ],
      },
    });
    template.resourceCountIs("AWS::EC2::FlowLog", 2);
  });
});
