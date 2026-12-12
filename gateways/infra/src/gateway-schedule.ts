import { functionSchedule } from "@repo/infra-constructs";
import { type Acknowledgment, Duration } from "aws-cdk-lib";
import {
  Alarm,
  ComparisonOperator,
  TreatMissingData,
} from "aws-cdk-lib/aws-cloudwatch";
import type { PolicyStatement, Role } from "aws-cdk-lib/aws-iam";
import type { Function } from "aws-cdk-lib/aws-lambda";
import { Construct } from "constructs";

import { placedFunction } from "./placed-function.ts";

const DAY = Duration.days(1);

export interface GatewayScheduleProps {
  readonly functionName: string;
  readonly roleName: string;
  readonly schedulerRoleName: string;
  readonly logGroupName: string;
  readonly failedAlarmName: string;
  /** The alarm on a day with no run, for a schedule that runs every day. */
  readonly missedAlarmName?: string;
  /** What the schedule does, from its entry in the gateway's configuration. */
  readonly description: string;
  /** When it runs, as a cron expression codegen has checked. EventBridge Scheduler reads it as UTC. */
  readonly scheduleExpression: string;
  readonly timeout: Duration;
  /** The schedule's bundle, `.gen/schedules/<name>/bundle.mjs` in the gateway's package. */
  readonly bundle: string;
  readonly environment: Readonly<Record<string, string>>;
  /** What the function may do beyond writing its logs and running in its subnets. */
  readonly statements: readonly PolicyStatement[];
  /** cdk-nag's findings on those statements' wildcards, acknowledged with the reason for each. */
  readonly acknowledgements: readonly Acknowledgment[];
  /** Its gateway's placement's subnets, by the parameter the network writes their IDs to. */
  readonly subnetIdsParameterName: string;
  /** Its gateway's placement's security group, by the parameter the network writes its ID to. */
  readonly securityGroupIdParameterName: string;
  /** Every schedule's function, as a name pattern such as `gateway-schedule-dev-*`. */
  readonly scheduleFunctions: string;
}

/**
 * One of a gateway's schedules: its function, the role it runs as, its log group, the schedule that
 * invokes it, and its alarms. In its gateway's placement, as the gateway is, so it reaches what the
 * gateway reaches and nothing else.
 *
 * Unlike a gateway's function it has no version and no alias: nothing calls it but its schedule,
 * which invokes it as it stands. It runs one at a time, so two runs never write the secret at once.
 * The alarms have no actions, as no alarm in the platform has yet.
 */
export class GatewaySchedule extends Construct {
  public readonly function: Function;
  public readonly role: Role;
  public readonly failedRuns: Alarm;
  public readonly missedRuns: Alarm | undefined;

  constructor(scope: Construct, id: string, props: GatewayScheduleProps) {
    super(scope, id);

    // Scheduler invokes the function as an event. A failed run isn't run again by Lambda or by
    // Scheduler: a script may have changed an upstream's credentials before it failed, and the next
    // run is the one that sees how things stand.
    const placed = placedFunction(this, {
      functionName: props.functionName,
      roleName: props.roleName,
      logGroupName: props.logGroupName,
      description: props.description,
      bundle: props.bundle,
      timeout: props.timeout,
      reservedConcurrentExecutions: 1,
      environment: props.environment,
      statements: props.statements,
      acknowledgements: props.acknowledgements,
      subnetIdsParameterName: props.subnetIdsParameterName,
      securityGroupIdParameterName: props.securityGroupIdParameterName,
      functions: props.scheduleFunctions,
    });
    this.function = placed.function;
    this.role = placed.role;

    functionSchedule(this, {
      scheduleId: "Schedule",
      scheduleName: props.functionName,
      description: props.description,
      scheduleExpression: props.scheduleExpression,
      function: this.function,
      roleName: props.schedulerRoleName,
    });

    // One failure is enough: a script that stops halfway may have left an upstream's credentials
    // changed and the secret not.
    this.failedRuns = new Alarm(this, "FailedRuns", {
      alarmName: props.failedAlarmName,
      alarmDescription: `A run of ${props.functionName} failed in the last day. Its log group, ${props.logGroupName}, says why.`,
      metric: this.function.metricErrors({ statistic: "Sum", period: DAY }),
      threshold: 1,
      comparisonOperator: ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      evaluationPeriods: 1,
      // Lambda publishes nothing for a day with no run, which the other alarm watches.
      treatMissingData: TreatMissingData.NOT_BREACHING,
    });

    // What the first can't see: a schedule that is disabled, one Scheduler can't invoke, and a
    // function that can't start, none of which counts as a failed run.
    this.missedRuns =
      props.missedAlarmName === undefined
        ? undefined
        : new Alarm(this, "MissedRuns", {
            alarmName: props.missedAlarmName,
            alarmDescription: `${props.functionName} runs every day, and didn't run in the last day.`,
            metric: this.function.metricInvocations({
              statistic: "Sum",
              period: DAY,
            }),
            threshold: 1,
            comparisonOperator: ComparisonOperator.LESS_THAN_THRESHOLD,
            evaluationPeriods: 1,
            // Lambda publishes nothing for a day with no run.
            treatMissingData: TreatMissingData.BREACHING,
          });
  }
}
