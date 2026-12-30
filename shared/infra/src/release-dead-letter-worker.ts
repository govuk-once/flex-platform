import { platformFunction } from "@repo/infra-constructs";
import type { DeadLetterConfig, ReleaseEventName } from "@repo/shared-release";
import { buildDeadLetterWorker } from "@repo/shared-release/build";
import { Duration, Stack } from "aws-cdk-lib";
import {
  Alarm,
  ComparisonOperator,
  TreatMissingData,
} from "aws-cdk-lib/aws-cloudwatch";
import type { Role } from "aws-cdk-lib/aws-iam";
import { AnyPrincipal, Effect, PolicyStatement } from "aws-cdk-lib/aws-iam";
import type { Function as LambdaFunction } from "aws-cdk-lib/aws-lambda";
import { EventSourceMapping } from "aws-cdk-lib/aws-lambda";
import type { ILogGroup } from "aws-cdk-lib/aws-logs";
import type { Queue } from "aws-cdk-lib/aws-sqs";
import { Construct } from "constructs";

import { logLineAlarm, releaseEvents } from "./log-line-alarm.ts";
import {
  RELEASE_DEAD_LETTER_WORKER_LOG_GROUP_NAME,
  RELEASE_DEAD_LETTER_WORKER_NAME,
} from "./names.ts";
import { RELEASE_WORKER_ACTIONS } from "./release-table.ts";
import { QUEUE_READER_ACTIONS } from "./release-worker.ts";

const DOCS =
  'See the release pipeline page of the platform\'s docs, "When a release is abandoned".';

/** How long the dead-letter worker may take over one message: one read and one write. */
export const DEAD_LETTER_WORKER_TIMEOUT = Duration.seconds(30);

/**
 * How old a message in the dead-letter queue may grow before an alarm. The worker takes one
 * within seconds, and one it gives back comes again every two minutes.
 */
export const DEAD_LETTER_MAX_AGE = Duration.minutes(10);

export interface ReleaseDeadLetterWorkerProps {
  /** The release queue's dead-letter queue, which the worker reads. */
  readonly deadLetters: Queue;
  /** The release table, by the name the worker is built with and by ARN. */
  readonly releaseTable: { readonly name: string; readonly arn: string };
}

/**
 * Gives up each release whose message the release queue moved to its dead-letter queue, so the
 * release table says no more attempts are coming. A function of its own, not the release worker:
 * Lambda holds a queue's visibility timeout to at least its reader's timeout, which is the
 * worker's 15 minutes, and this one needs none of the worker's access to bundles or domain
 * accounts. Its role may take the dead-letter queue's messages and change a release, and nothing
 * else, and the queue's policy lets no other role take one.
 *
 * Three alarms, with no action until the platform has alerting. Two are on its log: a release given
 * up, and a message it couldn't record, which goes round the dead-letter queue until it can or the
 * queue drops it. The third is on the age of the queue's oldest message, for a worker that isn't
 * running and so logs nothing.
 */
export class ReleaseDeadLetterWorker extends Construct {
  public readonly function: LambdaFunction;
  public readonly role: Role;
  /** A release was given up. */
  public readonly abandoned: Alarm;
  /** A release couldn't be recorded as given up. */
  public readonly failed: Alarm;
  /** A message has waited in the dead-letter queue longer than the worker leaves one. */
  public readonly waiting: Alarm;

  constructor(
    scope: Construct,
    id: string,
    props: ReleaseDeadLetterWorkerProps,
  ) {
    super(scope, id);

    const { deadLetters } = props;
    const config: DeadLetterConfig = {
      region: Stack.of(this).region,
      table: props.releaseTable.name,
    };
    const built = platformFunction(this, {
      functionName: RELEASE_DEAD_LETTER_WORKER_NAME,
      roleName: RELEASE_DEAD_LETTER_WORKER_NAME,
      logGroupName: RELEASE_DEAD_LETTER_WORKER_LOG_GROUP_NAME,
      policyName: "DeadLetters",
      statements: [
        new PolicyStatement({
          actions: QUEUE_READER_ACTIONS,
          resources: [deadLetters.queueArn],
        }),
        // To read a release, and give it up.
        new PolicyStatement({
          actions: RELEASE_WORKER_ACTIONS,
          resources: [props.releaseTable.arn],
        }),
      ],
      code: buildDeadLetterWorker(config),
      timeout: DEAD_LETTER_WORKER_TIMEOUT,
      memorySize: 256,
    });
    this.function = built.function;
    this.role = built.role;
    const { logGroup } = built;

    // In the queue's policy: a deny there holds whatever any principal's own policy allows.
    deadLetters.addToResourcePolicy(
      new PolicyStatement({
        sid: "DenyTakingButTheDeadLetterWorker",
        effect: Effect.DENY,
        principals: [new AnyPrincipal()],
        actions: [
          "sqs:ChangeMessageVisibility",
          "sqs:DeleteMessage",
          "sqs:ReceiveMessage",
        ],
        resources: [deadLetters.queueArn],
        conditions: {
          ArnNotEquals: { "aws:PrincipalArn": this.role.roleArn },
        },
      }),
    );

    new EventSourceMapping(this, "QueueSource", {
      target: this.function,
      eventSourceArn: deadLetters.queueArn,
      batchSize: 1,
      reportBatchItemFailures: true,
    });

    this.abandoned = this.alarmOn(logGroup, {
      id: "Abandoned",
      event: "release_abandoned",
      name: "shared-release-abandoned",
      description:
        "A release was tried as often as the release queue tries, and given up. The release table holds the step and the reason its last attempt stopped, and the release worker's log has each attempt.",
    });
    this.failed = this.alarmOn(logGroup, {
      id: "AbandonFailed",
      event: "release_failed",
      name: "shared-release-abandon-failed",
      description:
        "The dead-letter worker couldn't record a release as given up. Its message goes round the dead-letter queue until it can, for up to 14 days, and the release table says the release may still be tried.",
    });
    this.waiting = new Alarm(this, "Waiting", {
      alarmName: "shared-release-abandon-waiting",
      alarmDescription: `A message has been in the release's dead-letter queue for more than ${DEAD_LETTER_MAX_AGE.toMinutes()} minutes. The dead-letter worker isn't taking messages, or can't record one. ${DOCS}`,
      // SQS counts a message's age here from when it was moved to the queue.
      metric: deadLetters.metricApproximateAgeOfOldestMessage({
        statistic: "Maximum",
        period: Duration.minutes(5),
      }),
      threshold: DEAD_LETTER_MAX_AGE.toSeconds(),
      comparisonOperator: ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 1,
      // SQS publishes nothing for a queue with no message.
      treatMissingData: TreatMissingData.NOT_BREACHING,
    });
  }

  // Counts the log's lines of one event, and alarms on any.
  private alarmOn(
    logGroup: ILogGroup,
    alarm: {
      id: string;
      event: ReleaseEventName;
      name: string;
      description: string;
    },
  ): Alarm {
    return logLineAlarm(this, logGroup, {
      id: alarm.id,
      pattern: releaseEvents(alarm.event),
      name: alarm.name,
      description: `${alarm.description} ${DOCS}`,
    });
  }
}
