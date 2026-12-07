import { Duration } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { Effect, PolicyStatement } from "aws-cdk-lib/aws-iam";
import { describe, expect, it } from "vitest";

import { ACCOUNT, BUNDLE, stack } from "../test/helpers.ts";
import {
  GatewaySchedule,
  type GatewayScheduleProps,
} from "./gateway-schedule.ts";

const NAME = "gateway-schedule-sandbox-dvla-rotate";
const SECRET = `arn:aws:secretsmanager:eu-west-2:${ACCOUNT}:secret:gateway-sandbox-dvla-??????`;

// A schedule that doesn't run every day, with no missed-run alarm.
const DAILY_LESS: GatewayScheduleProps = {
  functionName: NAME,
  roleName: `${NAME}-execution`,
  schedulerRoleName: `${NAME}-scheduler`,
  logGroupName: "/flex/gateway/sandbox/dvla/schedule/rotate",
  failedAlarmName: `${NAME}-failed`,
  description: "Changes the upstream password and API key",
  scheduleExpression: "cron(0 3 * * ? *)",
  timeout: Duration.seconds(90),
  bundle: BUNDLE,
  environment: {
    FLEX_SCHEDULE_TARGET: "https://api.dvla.example",
    FLEX_UPSTREAM_SECRET_ARN: SECRET,
  },
  statements: [
    new PolicyStatement({
      effect: Effect.ALLOW,
      actions: ["secretsmanager:GetSecretValue"],
      resources: [SECRET],
    }),
  ],
  acknowledgements: [],
  subnetIdsParameterName: "/flex/network/sandbox/private-subnet-ids",
  securityGroupIdParameterName:
    "/flex/network/sandbox/security-group/private-gateway",
  scheduleFunctions: "gateway-schedule-sandbox-*",
};

const PROPS: GatewayScheduleProps = {
  ...DAILY_LESS,
  missedAlarmName: `${NAME}-missed`,
};

function build(props: GatewayScheduleProps = PROPS, nag = false) {
  const scope = stack(nag);
  new GatewaySchedule(scope, "Rotate", props);
  return scope;
}

describe("GatewaySchedule", () => {
  it("runs the schedule's bundle one at a time, with its timeout and environment", () => {
    const template = Template.fromStack(build());

    template.hasResourceProperties("AWS::Lambda::Function", {
      FunctionName: NAME,
      Description: "Changes the upstream password and API key",
      Runtime: "nodejs26.x",
      Architectures: ["arm64"],
      Handler: "bundle.handler",
      Timeout: 90,
      MemorySize: 1024,
      ReservedConcurrentExecutions: 1,
      Environment: { Variables: PROPS.environment },
      VpcConfig: Match.objectLike({ SubnetIds: Match.anyValue() }),
      LoggingConfig: {
        LogGroup: { Ref: Match.stringLikeRegexp("^RotateLogsLogGroup") },
      },
    });
  });

  it("has no version or alias, which nothing but its schedule would invoke", () => {
    const template = Template.fromStack(build());
    template.resourceCountIs("AWS::Lambda::Version", 0);
    template.resourceCountIs("AWS::Lambda::Alias", 0);
  });

  it("never runs a failed run again", () => {
    const template = Template.fromStack(build());
    template.hasResourceProperties("AWS::Lambda::EventInvokeConfig", {
      Qualifier: "$LATEST",
      MaximumRetryAttempts: 0,
      MaximumEventAgeInSeconds: 60,
    });
    template.hasResourceProperties("AWS::Scheduler::Schedule", {
      Target: Match.objectLike({
        RetryPolicy: { MaximumRetryAttempts: 0, MaximumEventAgeInSeconds: 60 },
      }),
    });
  });

  it("is invoked on its expression, in UTC, by an EventBridge Scheduler schedule and no rule", () => {
    const template = Template.fromStack(build());

    template.hasResourceProperties("AWS::Scheduler::Schedule", {
      Name: NAME,
      Description: "Changes the upstream password and API key",
      ScheduleExpression: "cron(0 3 * * ? *)",
      ScheduleExpressionTimezone: Match.absent(),
      FlexibleTimeWindow: { Mode: "OFF" },
      State: "ENABLED",
      Target: Match.objectLike({
        Arn: {
          "Fn::GetAtt": [Match.stringLikeRegexp("^RotateFunction"), "Arn"],
        },
        RoleArn: {
          "Fn::GetAtt": [Match.stringLikeRegexp("^RotateSchedulerRole"), "Arn"],
        },
      }),
    });
    template.resourceCountIs("AWS::Events::Rule", 0);
  });

  it("gives the schedule a role of its own, which only Scheduler in this account assumes, to invoke this function alone", () => {
    const template = Template.fromStack(build());

    template.hasResourceProperties("AWS::IAM::Role", {
      RoleName: `${NAME}-scheduler`,
      AssumeRolePolicyDocument: {
        Statement: [
          {
            Effect: "Allow",
            Principal: { Service: "scheduler.amazonaws.com" },
            Action: "sts:AssumeRole",
            Condition: {
              StringEquals: {
                "aws:SourceAccount": ACCOUNT,
                "aws:SourceArn": `arn:aws:scheduler:eu-west-2:${ACCOUNT}:schedule-group/default`,
              },
            },
          },
        ],
      },
      Policies: [
        {
          PolicyName: "Invoke",
          PolicyDocument: {
            Statement: [
              {
                Effect: "Allow",
                Action: "lambda:InvokeFunction",
                Resource: {
                  "Fn::GetAtt": [
                    Match.stringLikeRegexp("^RotateFunction"),
                    "Arn",
                  ],
                },
              },
            ],
          },
        },
      ],
    });
  });

  it("gives its role its logs, its network interfaces and the grants it is given, under its own name", () => {
    const template = Template.fromStack(build());

    template.hasResourceProperties("AWS::IAM::Role", {
      RoleName: `${NAME}-execution`,
      Policies: [
        {
          PolicyName: "Execution",
          PolicyDocument: {
            Statement: Match.arrayWith([
              {
                Effect: "Deny",
                Action: Match.arrayWith(["ec2:DetachNetworkInterface"]),
                Resource: "*",
                Condition: {
                  ArnLike: {
                    "lambda:SourceFunctionArn": `arn:aws:lambda:eu-west-2:${ACCOUNT}:function:gateway-schedule-sandbox-*`,
                  },
                },
              },
              {
                Effect: "Allow",
                Action: "secretsmanager:GetSecretValue",
                Resource: SECRET,
              },
            ]),
          },
        },
      ],
    });
    template.hasResourceProperties("AWS::Logs::LogGroup", {
      LogGroupName: "/flex/gateway/sandbox/dvla/schedule/rotate",
    });
  });

  it("alarms on a failed run in a day, and on a day with no run", () => {
    const template = Template.fromStack(build());

    template.hasResourceProperties("AWS::CloudWatch::Alarm", {
      AlarmName: `${NAME}-failed`,
      MetricName: "Errors",
      Statistic: "Sum",
      Period: 86_400,
      EvaluationPeriods: 1,
      Threshold: 1,
      ComparisonOperator: "GreaterThanOrEqualToThreshold",
      TreatMissingData: "notBreaching",
      AlarmActions: Match.absent(),
    });
    template.hasResourceProperties("AWS::CloudWatch::Alarm", {
      AlarmName: `${NAME}-missed`,
      MetricName: "Invocations",
      Statistic: "Sum",
      Period: 86_400,
      EvaluationPeriods: 1,
      Threshold: 1,
      ComparisonOperator: "LessThanThreshold",
      TreatMissingData: "breaching",
      AlarmActions: Match.absent(),
    });
  });

  it("has no missed-run alarm for a schedule that doesn't run every day", () => {
    const weekly: GatewayScheduleProps = {
      ...DAILY_LESS,
      scheduleExpression: "cron(0 3 ? * 2 *)",
    };
    const template = Template.fromStack(build(weekly));
    template.resourceCountIs("AWS::CloudWatch::Alarm", 1);
  });

  it("refuses a bundle that codegen hasn't written", () => {
    expect(() => build({ ...PROPS, bundle: "/nowhere/bundle.mjs" })).toThrow(
      `${NAME} has no bundle at /nowhere/bundle.mjs. Run pnpm codegen first.`,
    );
  });

  it("has no unacknowledged cdk-nag finding", () => {
    expect(() => Template.fromStack(build(PROPS, true))).not.toThrow();
  });
});
