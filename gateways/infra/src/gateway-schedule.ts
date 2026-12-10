import { existsSync } from "node:fs";
import { basename, dirname } from "node:path";

import {
  functionRoleStatements,
  PlatformLogGroup,
} from "@repo/infra-constructs";
import { type Acknowledgment, Duration, Stack, Validations } from "aws-cdk-lib";
import {
  Alarm,
  ComparisonOperator,
  TreatMissingData,
} from "aws-cdk-lib/aws-cloudwatch";
import {
  Effect,
  PolicyDocument,
  PolicyStatement,
  Role,
  ServicePrincipal,
} from "aws-cdk-lib/aws-iam";
import {
  Architecture,
  type CfnFunction,
  Code,
  Function,
  Runtime,
} from "aws-cdk-lib/aws-lambda";
import { CfnSchedule } from "aws-cdk-lib/aws-scheduler";
import { StringListParameter, StringParameter } from "aws-cdk-lib/aws-ssm";
import { Construct } from "constructs";

// As a gateway's. Lambda gives a function CPU in proportion to its memory, so this also sets how
// fast the bundle loads and a script's work is done.
const MEMORY_MB = 1024;
const DAY = Duration.days(1);
// Scheduler invokes the function as an event. A failed run isn't run again by Lambda or by
// Scheduler: a script may have changed an upstream's credentials before it failed, and the next
// run is the one that sees how things stand.
const EVENT_AGE = Duration.seconds(60);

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

    if (!existsSync(props.bundle)) {
      throw new Error(
        `${props.functionName} has no bundle at ${props.bundle}. Run pnpm codegen first.`,
      );
    }

    const { logGroup, key } = new PlatformLogGroup(this, "Logs", {
      logGroupName: props.logGroupName,
    });
    const execution = functionRoleStatements(this, {
      logGroupName: props.logGroupName,
      logGroupKey: key,
      functions: props.scheduleFunctions,
    });
    this.role = new Role(this, "Role", {
      roleName: props.roleName,
      assumedBy: new ServicePrincipal("lambda.amazonaws.com"),
      inlinePolicies: {
        Execution: new PolicyDocument({
          statements: [...execution.statements, ...props.statements],
        }),
      },
    });

    this.function = new Function(this, "Function", {
      functionName: props.functionName,
      description: props.description,
      runtime: Runtime.NODEJS_26_X,
      architecture: Architecture.ARM_64,
      // The bundle alone: codegen writes what it was built from beside it.
      code: Code.fromAsset(dirname(props.bundle), {
        exclude: ["*", `!${basename(props.bundle)}`],
      }),
      handler: `${basename(props.bundle).replace(/\.m?js$/, "")}.handler`,
      role: this.role,
      timeout: props.timeout,
      memorySize: MEMORY_MB,
      reservedConcurrentExecutions: 1,
      environment: { ...props.environment },
      logGroup,
      retryAttempts: 0,
      maxEventAge: EVENT_AGE,
    });
    // As a gateway's: the IDs the network writes to SSM, which CloudFormation resolves at deploy.
    (this.function.node.defaultChild as CfnFunction).vpcConfig = {
      subnetIds: StringListParameter.valueForTypedListParameter(
        this,
        props.subnetIdsParameterName,
      ),
      securityGroupIds: [
        StringParameter.valueForStringParameter(
          this,
          props.securityGroupIdParameterName,
        ),
      ],
    };

    // Written out rather than with CDK's Scheduler target, which makes its own role under an ID
    // derived from the stack, so the logical ID would differ between environments.
    const stack = Stack.of(this);
    const schedulerRole = new Role(this, "SchedulerRole", {
      roleName: props.schedulerRoleName,
      assumedBy: new ServicePrincipal("scheduler.amazonaws.com", {
        conditions: {
          // Scheduler gives its schedule group's ARN as the source, never the schedule's.
          StringEquals: {
            "aws:SourceAccount": stack.account,
            "aws:SourceArn": stack.formatArn({
              service: "scheduler",
              resource: "schedule-group",
              resourceName: "default",
            }),
          },
        },
      }),
      inlinePolicies: {
        Invoke: new PolicyDocument({
          statements: [
            new PolicyStatement({
              effect: Effect.ALLOW,
              actions: ["lambda:InvokeFunction"],
              resources: [this.function.functionArn],
            }),
          ],
        }),
      },
    });

    new CfnSchedule(this, "Schedule", {
      name: props.functionName,
      description: props.description,
      // No timezone, so UTC, as codegen documents the expression.
      scheduleExpression: props.scheduleExpression,
      flexibleTimeWindow: { mode: "OFF" },
      state: "ENABLED",
      target: {
        arn: this.function.functionArn,
        roleArn: schedulerRole.roleArn,
        retryPolicy: {
          maximumRetryAttempts: 0,
          maximumEventAgeInSeconds: EVENT_AGE.toSeconds(),
        },
      },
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

    Validations.of(this.role).acknowledge(
      ...execution.acknowledgements,
      ...props.acknowledgements,
      {
        id: "AwsSolutions-IAM5[Resource::*]",
        reason:
          "Only Lambda's network interface actions, which AWS requires on *, take it. The role's statements are tested exactly, so no other * can be added unseen.",
      },
    );
  }
}
