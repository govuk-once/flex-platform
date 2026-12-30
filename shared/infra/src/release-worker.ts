import { platformFunction, requireRegion } from "@repo/infra-constructs";
import { bundleKey } from "@repo/shared-common";
import {
  CODE_REFUSALS,
  RELEASE_RETENTION_SECONDS,
  RELEASE_TIMEOUT_SECONDS,
  type ReleaseConfig,
  type ReleaseTarget,
} from "@repo/shared-release";
import { buildReleaseWorker } from "@repo/shared-release/build";
import { Duration, Stack, Validations } from "aws-cdk-lib";
import type { Alarm } from "aws-cdk-lib/aws-cloudwatch";
import type { Role } from "aws-cdk-lib/aws-iam";
import { AnyPrincipal, Effect, PolicyStatement } from "aws-cdk-lib/aws-iam";
import type { Function as LambdaFunction } from "aws-cdk-lib/aws-lambda";
import { EventSourceMapping } from "aws-cdk-lib/aws-lambda";
import { FilterPattern, type ILogGroup } from "aws-cdk-lib/aws-logs";
import { Queue, QueueEncryption, RedrivePermission } from "aws-cdk-lib/aws-sqs";
import { Construct } from "constructs";

import { logLineAlarm, releaseEvents } from "./log-line-alarm.ts";
import {
  RELEASE_DEAD_LETTER_QUEUE_NAME,
  RELEASE_QUEUE_NAME,
  RELEASE_WORKER_LOG_GROUP_NAME,
  RELEASE_WORKER_NAME,
  SHARED_REGION,
} from "./names.ts";
import { RELEASE_WORKER_ACTIONS } from "./release-table.ts";

const DOCS =
  "See the release pipeline page of the platform's docs, \"When a release isn't what it says\".";

/** What Lambda needs to give a function a queue's messages, and take them back. */
export const QUEUE_READER_ACTIONS = [
  "sqs:ChangeMessageVisibility",
  "sqs:DeleteMessage",
  "sqs:GetQueueAttributes",
  "sqs:ReceiveMessage",
];

/**
 * The longest one attempt at a release may take. A first release creates a function in a VPC,
 * which Lambda can take minutes to make ready.
 */
export const RELEASE_TIMEOUT = Duration.seconds(RELEASE_TIMEOUT_SECONDS);

/**
 * How long the queue hides a release the worker has taken. Longer than a release may take, so no
 * release runs twice at once, and a failed one is tried again after it.
 */
export const RELEASE_VISIBILITY_TIMEOUT = Duration.minutes(20);

/**
 * How long the dead-letter queue hides a message the dead-letter worker has taken. Longer than the
 * worker may run, so a message it gives back comes again soon.
 */
export const DEAD_LETTER_VISIBILITY_TIMEOUT = Duration.minutes(2);

/** How many times a release is tried before it is moved to the dead-letter queue. */
export const RELEASE_ATTEMPTS = 3;

/**
 * How many releases run at once, each for another domain or environment. Lambda polls the queue
 * with at least two.
 */
export const RELEASE_CONCURRENCY = 2;

export interface ReleaseWorkerProps {
  /** The bucket every domain's bundles are kept in, in this stack's account and region. */
  readonly codeBucketName: string;
  /** Each domain in each environment the worker may release, and everything a release names. */
  readonly targets: readonly ReleaseTarget[];
  /** The one role that may ask for a release: the pipeline API's, by ARN. */
  readonly producerRoleArn: string;
  /** The table each release is recorded in, by the name the worker is built with and by ARN. */
  readonly releaseTable: { readonly name: string; readonly arn: string };
}

/**
 * The queue the pipeline API puts each release on, and the function that does it. The function is
 * built with what each domain's release names, so a domain it can release is one config gave it.
 *
 * The queue is FIFO, grouped by domain and environment, so one domain's releases run in the order
 * they were asked for, one at a time, while other domains' run alongside. A release that fails is
 * given back and tried again, and after a few tries is moved to the dead-letter queue.
 *
 * Its role may read a bundle and its tags, by version, and assume the deploy role of each domain it releases,
 * and nothing in a domain account itself. What a release may do there is the deploy role's to say.
 *
 * Anything in the account that IAM allows can invoke the function, and a function's policy can't
 * refuse it. So a message only names a release, which the worker reads from the release table,
 * where no role but the pipeline API's may record one. The queue's policy refuses, from anyone, a
 * message from any role but the API's, taking one by any role but the worker's, and a purge of or
 * moving messages out of either queue.
 *
 * Two alarms on its log, with no action until the platform has alerting: a message that names no
 * release the worker can do, and code that isn't what a release says it is. Neither happens to a
 * release that only fails.
 */
export class ReleaseWorker extends Construct {
  public readonly function: LambdaFunction;
  public readonly queue: Queue;
  /** Where the queue moves a release it has tried as often as it tries. */
  public readonly deadLetters: Queue;
  /** The role the worker runs as, which every deploy role it assumes trusts. */
  public readonly role: Role;
  /** A message named no release the worker can do. */
  public readonly unrecognised: Alarm;
  /** A bundle, or the code Lambda loaded, wasn't what the release said. */
  public readonly mismatched: Alarm;

  constructor(scope: Construct, id: string, props: ReleaseWorkerProps) {
    super(scope, id);

    const stack = Stack.of(this);
    requireRegion(
      this,
      SHARED_REGION,
      `The release worker runs in ${SHARED_REGION}`,
    );

    const queueArn = stack.formatArn({
      service: "sqs",
      resource: RELEASE_QUEUE_NAME,
    });
    const deadLetters = new Queue(this, "DeadLetters", {
      queueName: RELEASE_DEAD_LETTER_QUEUE_NAME,
      fifo: true,
      encryption: QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      retentionPeriod: Duration.days(14),
      visibilityTimeout: DEAD_LETTER_VISIBILITY_TIMEOUT,
      // By the release queue's ARN, not the queue, which names this one: each would wait for the
      // other.
      redriveAllowPolicy: {
        redrivePermission: RedrivePermission.BY_QUEUE,
        sourceQueues: [Queue.fromQueueArn(this, "Source", queueArn)],
      },
    });
    this.deadLetters = deadLetters;
    this.queue = new Queue(this, "Queue", {
      queueName: RELEASE_QUEUE_NAME,
      fifo: true,
      // SQS's own key: a message holds only a release's key, and Lambda reads the queue with no
      // grant on a key of ours.
      encryption: QueueEncryption.SQS_MANAGED,
      // The pipeline API names each release, so asking twice for one starts one.
      contentBasedDeduplication: false,
      enforceSSL: true,
      retentionPeriod: Duration.seconds(RELEASE_RETENTION_SECONDS),
      visibilityTimeout: RELEASE_VISIBILITY_TIMEOUT,
      deadLetterQueue: {
        queue: deadLetters,
        maxReceiveCount: RELEASE_ATTEMPTS,
      },
    });
    Validations.of(deadLetters).acknowledge({
      id: "AwsSolutions-SQS3",
      reason:
        "It is the release queue's dead-letter queue. The dead-letter worker gives a message back only while it can't record the release, which an alarm on its log says, so the queue keeps it to try again.",
    });

    const bundles = stack.formatArn({
      service: "s3",
      region: "",
      account: "",
      resource: props.codeBucketName,
      resourceName: bundleKey("*", "*"),
    });
    const deployRoles = props.targets.map(({ deployRoleArn }) => deployRoleArn);
    const config: ReleaseConfig = {
      bucket: props.codeBucketName,
      bucketOwner: stack.account,
      region: stack.region,
      table: props.releaseTable.name,
      targets: props.targets,
    };
    const built = platformFunction(this, {
      functionName: RELEASE_WORKER_NAME,
      roleName: RELEASE_WORKER_NAME,
      logGroupName: RELEASE_WORKER_LOG_GROUP_NAME,
      policyName: "Release",
      statements: [
        new PolicyStatement({
          actions: QUEUE_READER_ACTIONS,
          resources: [this.queue.queueArn],
        }),
        // To read each release, claim it, and record how it went.
        new PolicyStatement({
          actions: RELEASE_WORKER_ACTIONS,
          resources: [props.releaseTable.arn],
        }),
        // To read what GuardDuty tagged a bundle's version, then hash the version, before
        // anything is made of it. The bucket refuses the read of one that isn't tagged clean.
        new PolicyStatement({
          actions: [
            "s3:GetObject",
            "s3:GetObjectVersion",
            "s3:GetObjectVersionTagging",
          ],
          resources: [bundles],
          // Bucket names are global, so the grant names the account that owns the bucket too.
          conditions: {
            StringEquals: { "aws:ResourceAccount": stack.account },
          },
        }),
        ...(deployRoles.length === 0
          ? []
          : [
              new PolicyStatement({
                actions: ["sts:AssumeRole"],
                resources: deployRoles,
              }),
            ]),
      ],
      acknowledgements: [
        {
          id: `AwsSolutions-IAM5[Resource::${bundles}]`,
          reason:
            "A bundle's key holds its domain and its hash, which no stack knows. The grant is held to keys of that shape, and to reading them.",
        },
      ],
      code: buildReleaseWorker(config),
      timeout: RELEASE_TIMEOUT,
      // A bundle is hashed as it streams, so its size needs no memory to match.
      memorySize: 512,
    });
    this.function = built.function;
    this.role = built.role;
    this.denyAllButTheApiAndWorker(deadLetters, props.producerRoleArn);
    this.unrecognised = this.alarmOnUnrecognised(built.logGroup);
    this.mismatched = this.alarmOnMismatched(built.logGroup);

    // One release at a time, so each attempt is its own, and a failed one is given back alone.
    new EventSourceMapping(this, "QueueSource", {
      target: this.function,
      eventSourceArn: this.queue.queueArn,
      batchSize: 1,
      reportBatchItemFailures: true,
      maxConcurrency: RELEASE_CONCURRENCY,
    });
  }

  private alarmOnUnrecognised(logGroup: ILogGroup): Alarm {
    return logLineAlarm(this, logGroup, {
      id: "Unrecognised",
      pattern: releaseEvents(
        "release_invalid",
        "release_unknown",
        "release_unknown_target",
        "release_expired",
      ),
      name: "shared-release-unrecognised",
      description: `The release worker was given an event the release queue doesn't send, a release the release table doesn't hold, one for a domain and environment it isn't built to release, or one older than the queue keeps. The pipeline API asks for none of these. ${DOCS}`,
    });
  }

  // Not every refusal: one for a scan's result, or superseded, is a release working as it should.
  private alarmOnMismatched(logGroup: ILogGroup): Alarm {
    return logLineAlarm(this, logGroup, {
      id: "Mismatched",
      pattern: FilterPattern.all(
        releaseEvents("release_refused"),
        FilterPattern.any(
          ...Object.values(CODE_REFUSALS).map((reason) =>
            FilterPattern.stringValue(
              "$.telemetry.details.reason",
              "=",
              reason,
            ),
          ),
        ),
      ),
      name: "shared-release-mismatched",
      description: `A release was refused because the bundle in the code bucket, or the code Lambda loaded, doesn't have the hash the release names. ${DOCS}`,
    });
  }

  // In the queues' policies, not the roles': a deny there holds whatever any principal's own
  // policy allows. Lambda takes the queue's messages as the worker's role.
  private denyAllButTheApiAndWorker(
    deadLetters: Queue,
    producerRoleArn: string,
  ): void {
    const deny = (
      sid: string,
      actions: string[],
      conditions: Record<string, Record<string, string>>,
    ) =>
      new PolicyStatement({
        sid,
        effect: Effect.DENY,
        principals: [new AnyPrincipal()],
        actions,
        resources: [this.queue.queueArn],
        conditions,
      });

    this.queue.addToResourcePolicy(
      deny("DenySendsButThePipelineApi", ["sqs:SendMessage"], {
        ArnNotEquals: { "aws:PrincipalArn": producerRoleArn },
      }),
    );
    this.queue.addToResourcePolicy(
      deny(
        "DenyTakingButTheWorker",
        [
          "sqs:ChangeMessageVisibility",
          "sqs:DeleteMessage",
          "sqs:ReceiveMessage",
        ],
        { ArnNotEquals: { "aws:PrincipalArn": this.role.roleArn } },
      ),
    );
    // SQS moves a message to the dead-letter queue itself, as no principal, so no one sends one.
    // A message sent there would be taken for a release the queue gave up on.
    deadLetters.addToResourcePolicy(
      new PolicyStatement({
        sid: "DenySending",
        effect: Effect.DENY,
        principals: [new AnyPrincipal()],
        actions: ["sqs:SendMessage"],
        resources: [deadLetters.queueArn],
      }),
    );
    // Nothing of the platform's purges or moves messages. A purge drops releases asked for, or ones
    // yet to be recorded as given up, and a pipeline asks for a failed release again.
    for (const queue of [this.queue, deadLetters]) {
      queue.addToResourcePolicy(
        new PolicyStatement({
          sid: "DenyPurging",
          effect: Effect.DENY,
          principals: [new AnyPrincipal()],
          actions: ["sqs:PurgeQueue"],
          resources: [queue.queueArn],
        }),
      );
      queue.addToResourcePolicy(
        new PolicyStatement({
          sid: "DenyMovingMessages",
          effect: Effect.DENY,
          principals: [new AnyPrincipal()],
          actions: ["sqs:StartMessageMoveTask"],
          resources: [queue.queueArn],
        }),
      );
    }
  }
}
