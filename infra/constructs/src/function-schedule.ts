import { Stack } from "aws-cdk-lib";
import {
  Effect,
  PolicyDocument,
  PolicyStatement,
  Role,
  ServicePrincipal,
} from "aws-cdk-lib/aws-iam";
import type { IFunction } from "aws-cdk-lib/aws-lambda";
import { CfnSchedule } from "aws-cdk-lib/aws-scheduler";
import type { Construct } from "constructs";

export interface FunctionScheduleProps {
  /** The schedule's construct ID in `scope`. */
  readonly scheduleId: string;
  readonly scheduleName: string;
  readonly description: string;
  /** A rate or cron expression. It carries no timezone, so Scheduler reads a cron expression as UTC. */
  readonly scheduleExpression: string;
  /** The function the schedule invokes, and the only one its role may. */
  readonly function: IFunction;
  readonly roleName: string;
  /** The event the function is given. By default, one of Scheduler's own. */
  readonly input?: Readonly<Record<string, string>>;
}

/**
 * An EventBridge Scheduler schedule that invokes a function, and the role it invokes it as. Built
 * in `scope`, as `SchedulerRole` and the given `scheduleId`, rather than as a construct of its own,
 * so a construct that had built them itself keeps their IDs.
 *
 * Written out rather than with CDK's Scheduler target, which makes its own role under an ID derived
 * from the stack, so the logical ID would differ between environments.
 */
export function functionSchedule(
  scope: Construct,
  props: FunctionScheduleProps,
): void {
  const stack = Stack.of(scope);
  const role = new Role(scope, "SchedulerRole", {
    roleName: props.roleName,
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
            resources: [props.function.functionArn],
          }),
        ],
      }),
    },
  });

  new CfnSchedule(scope, props.scheduleId, {
    name: props.scheduleName,
    description: props.description,
    scheduleExpression: props.scheduleExpression,
    flexibleTimeWindow: { mode: "OFF" },
    state: "ENABLED",
    target: {
      arn: props.function.functionArn,
      roleArn: role.roleArn,
      ...(props.input && { input: JSON.stringify(props.input) }),
      // No retry: neither kind of schedule the platform has wants a failed run invoked again, and
      // each says why where it is built. 60 seconds is the shortest event age Scheduler takes.
      retryPolicy: { maximumRetryAttempts: 0, maximumEventAgeInSeconds: 60 },
    },
  });
}
