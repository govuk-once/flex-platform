import { Stack, Validations } from "aws-cdk-lib";
import {
  FlowLog,
  FlowLogDestination,
  FlowLogFileFormat,
  FlowLogResourceType,
  FlowLogTrafficType,
  type IVpc,
} from "aws-cdk-lib/aws-ec2";
import { PolicyStatement, Role, ServicePrincipal } from "aws-cdk-lib/aws-iam";
import { Bucket } from "aws-cdk-lib/aws-s3";
import { Construct } from "constructs";

import { logGroupArn } from "../arns.ts";
import { PlatformLogGroup } from "../log-group.ts";
import { rejectedFlowLogGroupName } from "./names.ts";

/**
 * Where an account's flow logs are written in a bucket. S3's own layout for the Hive-style
 * partitions `FlowLogs` asks for, so the bucket's policy holds each account to its own logs.
 */
export function flowLogKeyPrefix(account: string): string {
  return `AWSLogs/aws-account-id=${account}/`;
}

export interface FlowLogsProps {
  readonly environment: string;
  readonly vpc: IVpc;
  /**
   * The bucket every network of the stage writes its flow logs to, by name. It is in the stage's
   * shared account, and its policy lets this account write under `flowLogKeyPrefix`.
   */
  readonly bucketName: string;
}

/**
 * Every flow in the VPC, accepted and rejected, to the stage's flow log bucket. S3 rather than
 * CloudWatch Logs: flow logs are the platform's largest log by far, S3's delivery costs half as
 * much, and they stay out of log forwarding, which would index every record. Hive-style hourly
 * partitions, so Athena can read one account's window without scanning the rest. AWS's default
 * ten-minute aggregation: a connection kept open is one record per direction every ten minutes,
 * not every minute.
 *
 * The rejected flows go to a `PlatformLogGroup` in this account as well, which an alarm can count.
 * A rejection is the security signal in a flow log, something misconfigured or probing, and there
 * should be few, so the cost of sending every flow there is avoided.
 */
export class FlowLogs extends Construct {
  /** The rejected flows alone. */
  public readonly rejected: PlatformLogGroup;

  constructor(scope: Construct, id: string, props: FlowLogsProps) {
    super(scope, id);

    new FlowLog(this, "FlowLog", {
      resourceType: FlowLogResourceType.fromVpc(props.vpc),
      trafficType: FlowLogTrafficType.ALL,
      // By name: the bucket is another account's, so its own stack writes the policy that lets
      // log delivery in, and CDK adds nothing to a bucket it only names.
      destination: FlowLogDestination.toS3(
        Bucket.fromBucketName(this, "Store", props.bucketName),
        undefined,
        {
          fileFormat: FlowLogFileFormat.PLAIN_TEXT,
          hiveCompatiblePartitions: true,
          perHourPartition: true,
        },
      ),
    });

    this.rejected = this.logRejected(props);
  }

  private logRejected({ environment, vpc }: FlowLogsProps): PlatformLogGroup {
    const stack = Stack.of(this);
    const logGroupName = rejectedFlowLogGroupName(environment);
    const rejected = new PlatformLogGroup(this, "Rejected", { logGroupName });
    const logGroup = logGroupArn(stack, logGroupName);

    // CDK gives the role what it needs to write to the group; the key is ours to grant, through
    // CloudWatch Logs, for this log group alone.
    const role = new Role(this, "RejectedDelivery", {
      assumedBy: new ServicePrincipal("vpc-flow-logs.amazonaws.com", {
        conditions: { StringEquals: { "aws:SourceAccount": stack.account } },
      }),
    });
    role.addToPolicy(
      new PolicyStatement({
        actions: ["kms:Encrypt", "kms:GenerateDataKey*"],
        resources: [rejected.key.keyArn],
        conditions: {
          StringEquals: {
            "kms:ViaService": `logs.${stack.region}.amazonaws.com`,
          },
          ArnEquals: { "kms:EncryptionContext:aws:logs:arn": logGroup },
        },
      }),
    );

    new FlowLog(this, "RejectedFlowLog", {
      resourceType: FlowLogResourceType.fromVpc(vpc),
      trafficType: FlowLogTrafficType.REJECT,
      destination: FlowLogDestination.toCloudWatchLogs(rejected.logGroup, role),
    });

    Validations.of(role).acknowledge({
      id: "AwsSolutions-IAM5[Action::kms:GenerateDataKey*]",
      reason:
        "CloudWatch Logs chooses which GenerateDataKey call it makes; the grant holds only for the one key and log group.",
    });
    return rejected;
  }
}
