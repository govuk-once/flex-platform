import { existsSync } from "node:fs";
import { basename, dirname } from "node:path";

import {
  functionRoleStatements,
  PlatformLogGroup,
} from "@repo/infra-constructs";
import { type Acknowledgment, Duration, Validations } from "aws-cdk-lib";
import {
  PolicyDocument,
  type PolicyStatement,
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
import { StringListParameter, StringParameter } from "aws-cdk-lib/aws-ssm";
import type { Construct } from "constructs";

// Lambda gives a function CPU in proportion to its memory, so this also sets how fast the bundle
// loads and its work is done.
const MEMORY_MB = 1024;

/** The least Lambda takes: no retry, and the shortest wait for an event it has yet to run. */
export const ASYNC_INVOKE = {
  retryAttempts: 0,
  maxEventAge: Duration.seconds(60),
} as const;

export interface PlacedFunctionProps {
  readonly functionName: string;
  readonly roleName: string;
  readonly logGroupName: string;
  readonly description?: string;
  /** A bundle codegen writes, `bundle.mjs` under `.gen/` in the gateway's package. */
  readonly bundle: string;
  readonly timeout: Duration;
  readonly reservedConcurrentExecutions?: number;
  readonly environment: Readonly<Record<string, string>>;
  /** What the function may do beyond writing its logs and running in its subnets. */
  readonly statements: readonly PolicyStatement[];
  /** cdk-nag's findings on those statements' wildcards, acknowledged with the reason for each. */
  readonly acknowledgements: readonly Acknowledgment[];
  /** Its placement's subnets, by the parameter the network writes their IDs to. */
  readonly subnetIdsParameterName: string;
  /** Its placement's security group, by the parameter the network writes its ID to. */
  readonly securityGroupIdParameterName: string;
  /** Every function of its kind, as a name pattern such as `gateway-dev-*`. */
  readonly functions: string;
}

/**
 * A function in a gateway's placement, with the role it runs as and its log group: a gateway's, its
 * mock's or one of its schedules'. Built in `scope`, as `Logs`, `Role` and `Function`, rather than
 * as a construct of its own, so the construct that calls it keeps their IDs.
 */
export function placedFunction(
  scope: Construct,
  props: PlacedFunctionProps,
): { readonly function: Function; readonly role: Role } {
  if (!existsSync(props.bundle)) {
    throw new Error(
      `${props.functionName} has no bundle at ${props.bundle}. Run pnpm codegen first.`,
    );
  }

  const { logGroup, key } = new PlatformLogGroup(scope, "Logs", {
    logGroupName: props.logGroupName,
  });

  const execution = functionRoleStatements(scope, {
    logGroupName: props.logGroupName,
    logGroupKey: key,
    functions: props.functions,
  });

  const role = new Role(scope, "Role", {
    roleName: props.roleName,
    assumedBy: new ServicePrincipal("lambda.amazonaws.com"),
    inlinePolicies: {
      Execution: new PolicyDocument({
        statements: [...execution.statements, ...props.statements],
      }),
    },
  });

  const fn = new Function(scope, "Function", {
    functionName: props.functionName,
    ...(props.description !== undefined && { description: props.description }),
    runtime: Runtime.NODEJS_26_X,
    architecture: Architecture.ARM_64,
    // The bundle alone: codegen writes what it was built from beside it.
    code: Code.fromAsset(dirname(props.bundle), {
      exclude: ["*", `!${basename(props.bundle)}`],
    }),
    handler: `${basename(props.bundle).replace(/\.m?js$/, "")}.handler`,
    role,
    timeout: props.timeout,
    memorySize: MEMORY_MB,
    ...(props.reservedConcurrentExecutions !== undefined && {
      reservedConcurrentExecutions: props.reservedConcurrentExecutions,
    }),
    environment: { ...props.environment },
    logGroup,
    ...ASYNC_INVOKE,
    // Read only when a version is asked for.
    currentVersionOptions: ASYNC_INVOKE,
  });

  // The subnets and group are IDs the network writes to SSM, which CloudFormation resolves at
  // deploy, so there is no VPC to give the function's own `vpc` setting.
  (fn.node.defaultChild as CfnFunction).vpcConfig = {
    subnetIds: StringListParameter.valueForTypedListParameter(
      scope,
      props.subnetIdsParameterName,
    ),
    securityGroupIds: [
      StringParameter.valueForStringParameter(
        scope,
        props.securityGroupIdParameterName,
      ),
    ],
  };

  Validations.of(role).acknowledge(
    ...execution.acknowledgements,
    ...props.acknowledgements,
    {
      id: "AwsSolutions-IAM5[Resource::*]",
      reason:
        "Only Lambda's network interface actions, which AWS requires on *, take it. The role's statements are tested exactly, so no other * can be added unseen.",
    },
  );

  return { function: fn, role };
}
