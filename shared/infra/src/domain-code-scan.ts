import { logGroupArn, PlatformLogGroup } from "@repo/infra-constructs";
import { SCAN_CLEAN } from "@repo/shared-release";
import { Stack, Validations } from "aws-cdk-lib";
import type { Alarm } from "aws-cdk-lib/aws-cloudwatch";
import { Match, Rule } from "aws-cdk-lib/aws-events";
import { CfnMalwareProtectionPlan } from "aws-cdk-lib/aws-guardduty";
import {
  Effect,
  PolicyDocument,
  PolicyStatement,
  Role,
  ServicePrincipal,
} from "aws-cdk-lib/aws-iam";
import { FilterPattern, ResourcePolicy } from "aws-cdk-lib/aws-logs";
import type { Bucket } from "aws-cdk-lib/aws-s3";
import { Construct } from "constructs";

import { SCAN_VALIDATION_KEY } from "./domain-code-bucket.ts";
import { logLineAlarm } from "./log-line-alarm.ts";
import {
  DOMAIN_CODE_SCAN_LOG_GROUP_NAME,
  DOMAIN_CODE_SCAN_NAME,
} from "./names.ts";

// GuardDuty's own names: the rule it makes to hear of the bucket's uploads, and its events.
const MANAGED_RULE_NAMES = "DO-NOT-DELETE-AmazonGuardDutyMalwareProtectionS3*";
const MANAGED_RULE_OWNER = "malware-protection-plan.guardduty.amazonaws.com";
const EVENT_SOURCE = "aws.guardduty";
const EVENT_TYPES = "GuardDuty Malware Protection";
const TAGGING_FAILED_EVENT =
  "GuardDuty Malware Protection Post Scan Action Failed";

const DOCS =
  'See the release pipeline page of the platform\'s docs, "When a scan needs attention".';

export interface DomainCodeScanProps {
  /** The code bucket, by name: a plain string, which the role's grants are written with. */
  readonly bucketName: string;
  /** The code bucket itself, whose policy the scan waits for. */
  readonly bucket: Bucket;
}

/**
 * GuardDuty Malware Protection for S3, on the code bucket. GuardDuty scans every object as it is
 * uploaded, then tags it `GuardDutyMalwareScanStatus` with what it found. The bucket's policy
 * lets nothing read a bundle until that tag says it is clean, and the release worker waits for
 * it. The plan needs no GuardDuty detector.
 *
 * GuardDuty works as a role of ours, granted what AWS's guide to the role lists, less the KMS
 * key an S3-managed bucket doesn't have:
 *
 * - to make and watch the EventBridge rule it hears of uploads through, and turn the bucket's
 *   notifications to EventBridge on;
 * - to read every object, and tag it;
 * - to write its one test object, and check the bucket is the account's.
 *
 * The bucket's policy names this role, by its fixed name, as the only one that may tag an object
 * or read one not tagged clean.
 *
 * GuardDuty sends each scan's result, and each change to the plan's status, to the account's
 * default event bus. A rule keeps them in a log group, with two alarms on it, which have no
 * action until the platform has alerting: a scan that didn't find the object clean, and a scan
 * that isn't working. The release worker reads the tag, never these events.
 */
export class DomainCodeScan extends Construct {
  /** The role GuardDuty scans as. */
  public readonly role: Role;
  /** A scan found something other than a clean object. */
  public readonly flagged: Alarm;
  /** The plan isn't working as it should, or a result couldn't be tagged. */
  public readonly failing: Alarm;

  constructor(scope: Construct, id: string, props: DomainCodeScanProps) {
    super(scope, id);

    const stack = Stack.of(this);
    const bucket = stack.formatArn({
      service: "s3",
      region: "",
      account: "",
      resource: props.bucketName,
    });
    const objects = `${bucket}/*`;
    const managedRules = stack.formatArn({
      service: "events",
      resource: "rule",
      resourceName: MANAGED_RULE_NAMES,
    });

    this.role = new Role(this, "Role", {
      roleName: DOMAIN_CODE_SCAN_NAME,
      assumedBy: new ServicePrincipal(MANAGED_RULE_OWNER),
      inlinePolicies: {
        Scan: new PolicyDocument({
          statements: [
            new PolicyStatement({
              actions: [
                "events:DeleteRule",
                "events:PutRule",
                "events:PutTargets",
                "events:RemoveTargets",
              ],
              resources: [managedRules],
              conditions: {
                StringLike: { "events:ManagedBy": MANAGED_RULE_OWNER },
              },
            }),
            new PolicyStatement({
              actions: ["events:DescribeRule", "events:ListTargetsByRule"],
              resources: [managedRules],
            }),
            // The notifications, to turn the bucket's to EventBridge on. The listing, to check
            // the bucket is this account's.
            new PolicyStatement({
              actions: [
                "s3:GetBucketNotification",
                "s3:ListBucket",
                "s3:PutBucketNotification",
              ],
              resources: [bucket],
            }),
            new PolicyStatement({
              actions: ["s3:PutObject"],
              resources: [`${bucket}/${SCAN_VALIDATION_KEY}`],
            }),
            // To read each object, to scan it, and tag it with what the scan found.
            new PolicyStatement({
              actions: [
                "s3:GetObject",
                "s3:GetObjectTagging",
                "s3:GetObjectVersion",
                "s3:GetObjectVersionTagging",
                "s3:PutObjectTagging",
                "s3:PutObjectVersionTagging",
              ],
              resources: [objects],
            }),
          ],
        }),
      },
    });
    Validations.of(this.role).acknowledge(
      {
        id: `AwsSolutions-IAM5[Resource::${objects}]`,
        reason:
          "GuardDuty scans and tags every object uploaded to the code bucket, whatever its key.",
      },
      {
        id: `AwsSolutions-IAM5[Resource::${managedRules}]`,
        reason:
          "GuardDuty names the rule it makes for the bucket itself. The grant is held to rules of its naming, and to changing only one EventBridge says GuardDuty manages.",
      },
    );

    const plan = new CfnMalwareProtectionPlan(this, "Plan", {
      role: this.role.roleArn,
      protectedResource: { s3Bucket: { bucketName: props.bucketName } },
      actions: { tagging: { status: "ENABLED" } },
    });
    // GuardDuty checks what its role can do as the plan is made. The role's policy is part of
    // the role, which the plan names. The bucket's policy isn't named, so it is said here.
    const { policy } = props.bucket;
    if (policy === undefined) {
      throw new Error(`${this.node.path}: the code bucket has no policy`);
    }
    plan.node.addDependency(policy);

    // Events go to the log group as EventBridge itself, which a log group's own policy admits.
    // CDK's own target for a log group adds a function to write that policy.
    const { logGroup } = new PlatformLogGroup(this, "Events", {
      logGroupName: DOMAIN_CODE_SCAN_LOG_GROUP_NAME,
    });
    const eventsLog = logGroupArn(stack, DOMAIN_CODE_SCAN_LOG_GROUP_NAME);
    new ResourcePolicy(this, "EventsPolicy", {
      resourcePolicyName: DOMAIN_CODE_SCAN_NAME,
      policyStatements: [
        new PolicyStatement({
          effect: Effect.ALLOW,
          principals: [
            new ServicePrincipal("events.amazonaws.com"),
            new ServicePrincipal("delivery.logs.amazonaws.com"),
          ],
          actions: ["logs:CreateLogStream", "logs:PutLogEvents"],
          resources: [`${eventsLog}:*`],
        }),
      ],
    });
    // Every event of Malware Protection's: each scan's result, the plan's status, and a result
    // it couldn't tag.
    new Rule(this, "EventsRule", {
      ruleName: DOMAIN_CODE_SCAN_NAME,
      description:
        "Keeps GuardDuty's events about the code bucket's malware scans",
      eventPattern: {
        source: [EVENT_SOURCE],
        detailType: Match.prefix(EVENT_TYPES),
      },
      targets: [{ bind: () => ({ arn: eventsLog }) }],
    });

    const scanResult = "$.detail.scanResultDetails.scanResultStatus";
    this.flagged = logLineAlarm(this, logGroup, {
      id: "Flagged",
      // A result, of any value but clean: one GuardDuty adds later too.
      pattern: FilterPattern.all(
        FilterPattern.exists(scanResult),
        FilterPattern.stringValue(scanResult, "!=", SCAN_CLEAN),
      ),
      name: "shared-release-scan-flagged",
      description: `GuardDuty scanned an object in the code bucket and didn't find it clean: it found a threat, couldn't scan the object, or failed. Nothing can read the object, and no release of it will run, unless it was tagged clean before: then it keeps its tag and its function keeps running, and a person decides what to do. The event in ${DOMAIN_CODE_SCAN_LOG_GROUP_NAME} names the object and what was found. ${DOCS}`,
    });
    this.failing = logLineAlarm(this, logGroup, {
      id: "Failing",
      pattern: FilterPattern.any(
        FilterPattern.stringValue("$.detail.resourceStatus", "=", "WARNING"),
        FilterPattern.stringValue("$.detail.resourceStatus", "=", "ERROR"),
        FilterPattern.stringValue("$.detail-type", "=", TAGGING_FAILED_EVENT),
      ),
      name: "shared-release-scan-failing",
      description: `GuardDuty's malware protection plan for the code bucket reported a warning or an error, or couldn't tag an object it scanned. A bundle with no tag can't be read, so its release waits and is then given up. A bundle tagged clean keeps its tag whatever a later scan finds, which GuardDuty reports as a tag it couldn't write. The event in ${DOMAIN_CODE_SCAN_LOG_GROUP_NAME} gives GuardDuty's reason. ${DOCS}`,
    });
  }
}
