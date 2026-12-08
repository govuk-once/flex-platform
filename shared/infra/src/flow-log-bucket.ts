import {
  flowLogKeyPrefix,
  NETWORK_REGION,
  PlatformBucket,
} from "@repo/infra-constructs";
import { Duration, Validations } from "aws-cdk-lib";
import { Effect, PolicyStatement, ServicePrincipal } from "aws-cdk-lib/aws-iam";
import { type Bucket, StorageClass } from "aws-cdk-lib/aws-s3";
import { Construct } from "constructs";

/** As long as the platform keeps its log groups. */
export const FLOW_LOG_RETENTION = Duration.days(365);

/** After a month a flow log is read rarely, if ever. */
export const FLOW_LOG_ARCHIVE_AFTER = Duration.days(30);

export interface FlowLogBucketProps {
  /** Named, since each network's flow log writes to it by name. */
  readonly bucketName: string;
  /** The accounts whose networks write their flow logs here, each once. */
  readonly sourceAccounts: readonly string[];
}

/**
 * Where every network of the stage keeps its flow logs: one bucket, each account's logs under its
 * own prefix, so Athena reads any account's flows, or all of them, from one place.
 *
 * Each version of a log is locked for a year, moves to cheaper storage after a month, and is
 * deleted at the year's end.
 *
 * The bucket's policy lets log delivery write for each source account, under that account's prefix
 * and nowhere else. The bucket is another account's to the flow log, so nothing adds these
 * statements for it.
 */
export class FlowLogBucket extends Construct {
  public readonly bucket: Bucket;

  constructor(scope: Construct, id: string, props: FlowLogBucketProps) {
    super(scope, id);

    const { bucket } = new PlatformBucket(this, "Store", {
      bucketName: props.bucketName,
      lockedFor: FLOW_LOG_RETENTION,
    });
    this.bucket = bucket;

    bucket.addLifecycleRule({
      transitions: [
        {
          storageClass: StorageClass.GLACIER_INSTANT_RETRIEVAL,
          transitionAfter: FLOW_LOG_ARCHIVE_AFTER,
        },
      ],
      expiration: FLOW_LOG_RETENTION,
      // The lock keeps every version for the retention, however it stops being current; this
      // removes one once it is no longer current and its lock has ended, rather than a year later.
      noncurrentVersionExpiration: Duration.days(1),
    });

    const delivery = new ServicePrincipal("delivery.logs.amazonaws.com");
    const deliveryArn = (account: string) =>
      `arn:aws:logs:${NETWORK_REGION}:${account}:*`;

    // The statements AWS documents for a flow log's bucket, once per account: the account in the
    // key is the one the delivery is for.
    for (const account of props.sourceAccounts) {
      bucket.addToResourcePolicy(
        new PolicyStatement({
          sid: `DeliverFlowLogs${account}`,
          effect: Effect.ALLOW,
          principals: [delivery],
          actions: ["s3:PutObject"],
          resources: [bucket.arnForObjects(`${flowLogKeyPrefix(account)}*`)],
          conditions: {
            StringEquals: {
              "s3:x-amz-acl": "bucket-owner-full-control",
              "aws:SourceAccount": account,
            },
            ArnLike: { "aws:SourceArn": deliveryArn(account) },
          },
        }),
      );
    }
    if (props.sourceAccounts.length > 0) {
      bucket.addToResourcePolicy(
        new PolicyStatement({
          sid: "CheckFlowLogDelivery",
          effect: Effect.ALLOW,
          principals: [delivery],
          actions: ["s3:GetBucketAcl", "s3:ListBucket"],
          resources: [bucket.bucketArn],
          conditions: {
            StringEquals: { "aws:SourceAccount": props.sourceAccounts },
            ArnLike: {
              "aws:SourceArn": props.sourceAccounts.map(deliveryArn),
            },
          },
        }),
      );
    }

    Validations.of(bucket).acknowledge({
      id: "AwsSolutions-S1",
      reason:
        "The bucket holds only flow logs, which log delivery writes. Access logs for it would record little but those writes.",
    });
  }
}
