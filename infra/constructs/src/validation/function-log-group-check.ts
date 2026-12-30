import { ResourceCheck } from "./resource-check.ts";

export const FUNCTION_LOG_GROUP_RULE = "Flex-FunctionLogGroup";

/**
 * Fails synth on any Lambda function that doesn't name the log group it writes to. Lambda gives one
 * that doesn't a log group it creates itself when the function first writes, unencrypted, kept
 * forever and in no template, so `LogGroupCheck` never sees it. That includes a function CDK
 * makes for itself. The group may be in another stack, as Lambda@Edge's is, so only that one is
 * named is checked here.
 */
export class FunctionLogGroupCheck extends ResourceCheck {
  constructor() {
    super({
      name: FUNCTION_LOG_GROUP_RULE,
      description:
        "A Lambda function must name the log group it writes to, or Lambda creates one of its own.",
      fix: "Create the function with platformFunction from @repo/infra-constructs, or set its log group to a PlatformLogGroup's.",
      type: "AWS::Lambda::Function",
      faults: (resource) => {
        const logging = resource.Properties?.LoggingConfig as
          { LogGroup?: unknown } | undefined;
        return logging?.LogGroup === undefined
          ? ["Properties/LoggingConfig/LogGroup"]
          : [];
      },
    });
  }
}
