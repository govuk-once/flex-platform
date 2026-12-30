import { Stack } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { Code, Function, Runtime } from "aws-cdk-lib/aws-lambda";
import { assert, describe, expect, it } from "vitest";

import { cdkApp } from "./cdk-app.ts";
import {
  functionSchedule,
  type FunctionScheduleProps,
} from "./function-schedule.ts";

function build(props: Pick<FunctionScheduleProps, "input"> = {}): Stack {
  const stack = new Stack(cdkApp(), "Test", {
    env: { account: "123456789012", region: "eu-west-2" },
  });
  const fn = new Function(stack, "Function", {
    functionName: "example-function",
    runtime: Runtime.NODEJS_26_X,
    handler: "index.handler",
    code: Code.fromInline("exports.handler = async () => undefined;"),
  });
  functionSchedule(stack, {
    scheduleId: "Example",
    scheduleName: "example-schedule",
    description: "Runs the example",
    scheduleExpression: "cron(0 3 * * ? *)",
    function: fn,
    roleName: "example-scheduler-role",
    ...props,
  });
  return stack;
}

// The logical ID of the one resource of the type, and with the properties, the template holds.
function onlyId(
  template: Template,
  type: string,
  properties: Record<string, unknown> = {},
): string {
  const ids = Object.keys(
    template.findResources(type, { Properties: properties }),
  );
  expect(ids).toHaveLength(1);
  const [id] = ids;
  assert.isDefined(id);
  return id;
}

describe("functionSchedule", () => {
  it("builds its parts in the caller's scope, under the IDs it was given", () => {
    const template = Template.fromStack(build());

    expect(onlyId(template, "AWS::Scheduler::Schedule")).toBe("Example");
    expect(
      onlyId(template, "AWS::IAM::Role", {
        RoleName: "example-scheduler-role",
      }),
    ).toMatch(/^SchedulerRole[0-9A-F]{8}$/);
  });

  it("lets only Scheduler assume the role, for this account's default schedule group", () => {
    const template = Template.fromStack(build());

    template.hasResourceProperties("AWS::IAM::Role", {
      RoleName: "example-scheduler-role",
      AssumeRolePolicyDocument: {
        Statement: [
          {
            Action: "sts:AssumeRole",
            Effect: "Allow",
            Principal: { Service: "scheduler.amazonaws.com" },
            Condition: {
              StringEquals: {
                "aws:SourceAccount": "123456789012",
                "aws:SourceArn":
                  "arn:aws:scheduler:eu-west-2:123456789012:schedule-group/default",
              },
            },
          },
        ],
      },
    });
  });

  it("lets the role invoke the function and nothing else", () => {
    const template = Template.fromStack(build());
    const functionId = onlyId(template, "AWS::Lambda::Function");

    template.hasResourceProperties("AWS::IAM::Role", {
      RoleName: "example-scheduler-role",
      Policies: [
        {
          PolicyName: "Invoke",
          PolicyDocument: {
            Statement: [
              {
                Effect: "Allow",
                Action: "lambda:InvokeFunction",
                Resource: { "Fn::GetAtt": [functionId, "Arn"] },
              },
            ],
          },
        },
      ],
    });
  });

  it("invokes the function on time, as the role, and never again", () => {
    const template = Template.fromStack(build());
    const functionId = onlyId(template, "AWS::Lambda::Function");
    const roleId = onlyId(template, "AWS::IAM::Role", {
      RoleName: "example-scheduler-role",
    });

    template.hasResourceProperties("AWS::Scheduler::Schedule", {
      Name: "example-schedule",
      Description: "Runs the example",
      ScheduleExpression: "cron(0 3 * * ? *)",
      FlexibleTimeWindow: { Mode: "OFF" },
      State: "ENABLED",
      Target: {
        Arn: { "Fn::GetAtt": [functionId, "Arn"] },
        RoleArn: { "Fn::GetAtt": [roleId, "Arn"] },
        RetryPolicy: { MaximumRetryAttempts: 0, MaximumEventAgeInSeconds: 60 },
        Input: Match.absent(),
      },
    });
  });

  it("gives the function the event it is told to", () => {
    Template.fromStack(build({ input: {} })).hasResourceProperties(
      "AWS::Scheduler::Schedule",
      { Target: { Input: "{}" } },
    );
  });
});
