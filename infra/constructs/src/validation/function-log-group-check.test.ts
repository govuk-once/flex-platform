import { Stack, Validations } from "aws-cdk-lib";
import { CfnFunction } from "aws-cdk-lib/aws-lambda";
import { describe, expect, it } from "vitest";

import { cdkApp } from "../cdk-app.ts";
import { PlatformLogGroup } from "../log-group.ts";
import {
  FUNCTION_LOG_GROUP_RULE,
  FunctionLogGroupCheck,
} from "./function-log-group-check.ts";

function checkedStack() {
  const app = cdkApp();
  Validations.of(app).addPlugins(new FunctionLogGroupCheck());
  const stack = new Stack(app, "Test", {
    env: { account: "123456789012", region: "eu-west-2" },
  });
  return { app, stack };
}

function functionIn(
  stack: Stack,
  loggingConfig?: CfnFunction.LoggingConfigProperty,
) {
  new CfnFunction(stack, "Function", {
    role: "arn:aws:iam::123456789012:role/example",
    runtime: "nodejs26.x",
    handler: "index.handler",
    code: { zipFile: "exports.handler = async () => ({});" },
    ...(loggingConfig !== undefined && { loggingConfig }),
  });
}

describe("FunctionLogGroupCheck", () => {
  it("passes a function that logs to a log group in its stack", () => {
    const { app, stack } = checkedStack();
    const { logGroup } = new PlatformLogGroup(stack, "Logs");
    functionIn(stack, { logGroup: logGroup.logGroupName });

    expect(() => app.synth()).not.toThrow();
  });

  // As Lambda@Edge does, whose log group is in a stack of its own.
  it("passes a function that logs to a log group it names", () => {
    const { app, stack } = checkedStack();
    functionIn(stack, { logGroup: "/flex/example" });

    expect(() => app.synth()).not.toThrow();
  });

  it("fails synth on a function with no logging configuration", () => {
    const { app, stack } = checkedStack();
    functionIn(stack);

    expect(() => app.synth()).toThrow(FUNCTION_LOG_GROUP_RULE);
  });

  it("fails synth on a function whose logging configuration names no log group", () => {
    const { app, stack } = checkedStack();
    functionIn(stack, { logFormat: "JSON" });

    expect(() => app.synth()).toThrow(FUNCTION_LOG_GROUP_RULE);
  });
});
