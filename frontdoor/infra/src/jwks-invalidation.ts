import { buildJwksInvalidationFunction } from "@repo/frontdoor-jwks-invalidation/build";
import { platformFunction } from "@repo/infra-constructs";
import { Duration, Stack } from "aws-cdk-lib";
import {
  Alarm,
  ComparisonOperator,
  TreatMissingData,
} from "aws-cdk-lib/aws-cloudwatch";
import type { Table } from "aws-cdk-lib/aws-dynamodb";
import { Effect, PolicyStatement, type Role } from "aws-cdk-lib/aws-iam";
import {
  EventSourceMapping,
  type Function as LambdaFunction,
  StartingPosition,
} from "aws-cdk-lib/aws-lambda";
import { Construct } from "constructs";

import {
  DISTRIBUTION_ID_PARAMETER,
  jwksInvalidationAlarmName,
  jwksInvalidationFunctionName,
  jwksInvalidationLogGroupName,
  jwksInvalidationRoleName,
} from "./names.ts";

/**
 * How long Lambda keeps giving the function a change it failed on. CloudFront keeps no copy of the
 * key set longer, so by then there is nothing left to invalidate.
 */
export const JWKS_INVALIDATION_RETRIED_FOR = Duration.hours(1);

/** The alarm's period. A failure is retried well inside it. */
export const JWKS_INVALIDATION_ALARM_PERIOD = Duration.minutes(5);

export interface JwksInvalidationProps {
  readonly environment: string;
  /** The table of public keys, in this stack, which must have a stream. */
  readonly publicKeys: Table;
}

/**
 * The function that has CloudFront drop its copies of the key set when the public keys change,
 * and what invokes it: the table's stream. Every change invokes it, whatever the change, so a key
 * that is revoked stops being served from a copy.
 *
 * Its role may read that one stream and the parameter that holds the distribution's ID, and write
 * to its own log group. The distribution's stack lets the role invalidate, since only it can name
 * the distribution.
 *
 * Lambda gives the function a change again until it succeeds, for an hour.
 */
export class JwksInvalidation extends Construct {
  public readonly function: LambdaFunction;
  /** The role the function runs as, which the distribution's stack lets invalidate. */
  public readonly role: Role;
  /**
   * Invocations that failed in two of the last three periods. It has no actions, so it notifies
   * no one. One failure doesn't set it off: Lambda gives the function the change again.
   */
  public readonly failures: Alarm;

  constructor(scope: Construct, id: string, props: JwksInvalidationProps) {
    super(scope, id);

    const stack = Stack.of(this);
    const { environment, publicKeys } = props;
    const streamArn = publicKeys.tableStreamArn;
    if (streamArn === undefined) {
      throw new Error(
        `${this.node.path}: the public keys table has no stream to invoke the function`,
      );
    }

    const { function: fn, role } = platformFunction(this, {
      functionName: jwksInvalidationFunctionName(environment),
      roleName: jwksInvalidationRoleName(environment),
      logGroupName: jwksInvalidationLogGroupName(environment),
      policyName: "JwksInvalidation",
      statements: [
        // What Lambda reads a stream with, as the function's role.
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: [
            "dynamodb:DescribeStream",
            "dynamodb:GetRecords",
            "dynamodb:GetShardIterator",
          ],
          resources: [streamArn],
        }),
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["dynamodb:ListStreams"],
          resources: ["*"],
        }),
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["ssm:GetParameter"],
          resources: [
            stack.formatArn({
              service: "ssm",
              resource: "parameter",
              // The name starts with a slash, which the ARN holds once.
              resourceName: DISTRIBUTION_ID_PARAMETER.slice(1),
            }),
          ],
        }),
      ],
      acknowledgements: [
        {
          id: "AwsSolutions-IAM5[Resource::*]",
          reason:
            "Lambda lists streams to read one, and dynamodb:ListStreams can't be held to a stream. It gives the names of streams, and nothing a stream holds.",
        },
      ],
      // The bundle is per environment, so it's built at synth.
      code: buildJwksInvalidationFunction({
        distributionIdParameter: DISTRIBUTION_ID_PARAMETER,
      }),
      // Longer than both tries at each of its two calls take, so a call that fails is the
      // function's own failure to log, never Lambda's.
      timeout: Duration.seconds(30),
      memorySize: 256,
    });
    this.function = fn;
    this.role = role;

    // From the oldest change the stream holds, so none made before this exists is missed. One
    // invocation takes every change waiting, and a table's changes come to it in order, one
    // invocation at a time.
    new EventSourceMapping(this, "Stream", {
      target: this.function,
      eventSourceArn: streamArn,
      startingPosition: StartingPosition.TRIM_HORIZON,
      batchSize: 100,
      maxRecordAge: JWKS_INVALIDATION_RETRIED_FOR,
    });

    this.failures = new Alarm(this, "Failures", {
      alarmName: jwksInvalidationAlarmName(environment),
      alarmDescription: `The JWKS invalidation in ${environment} failed in two of the last three ${String(JWKS_INVALIDATION_ALARM_PERIOD.toMinutes())}-minute periods. See the sealing keys page of the platform's docs, "When an invalidation fails".`,
      metric: this.function.metricErrors({
        statistic: "Sum",
        period: JWKS_INVALIDATION_ALARM_PERIOD,
      }),
      threshold: 1,
      comparisonOperator: ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      evaluationPeriods: 3,
      datapointsToAlarm: 2,
      // Lambda publishes nothing for a period in which the table didn't change.
      treatMissingData: TreatMissingData.NOT_BREACHING,
    });
  }
}
