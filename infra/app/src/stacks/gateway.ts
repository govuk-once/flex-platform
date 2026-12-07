import { callerTokenAudience } from "@repo/frontdoor-shared";
import { gatewayFunctionName } from "@repo/gateway-core";
import {
  GatewayFunction,
  gatewayFunctionPattern,
  gatewayLogGroupName,
  gatewayRoleName,
  GatewaySchedule,
  GatewaySecret,
  gatewaySecretName,
  gatewaySecretPattern,
  scheduleAccess,
  scheduleFailedAlarmName,
  scheduleFunctionName,
  scheduleFunctionPattern,
  scheduleLogGroupName,
  scheduleMissedAlarmName,
  scheduleRoleName,
  schedulerRoleName,
  upstreamAccess,
} from "@repo/gateway-infra";
import {
  endpointAddressParameterName,
  endpointIdParameterName,
  NETWORK_REGION,
  roleArn,
  securityGroupIdParameterName,
  subnetIdsParameterName,
} from "@repo/infra-constructs";
import { Duration, Stack } from "aws-cdk-lib";
import { Effect, PolicyStatement } from "aws-cdk-lib/aws-iam";
import { StringParameter } from "aws-cdk-lib/aws-ssm";
import type { Construct } from "constructs";

import type {
  DomainAccountConfig,
  EnvironmentConfig,
  GatewayConfig,
} from "../config/types.ts";
import type { ScheduleBundle } from "../gateway-bundle.ts";
import { callerTokenPublicKeysTableArn } from "./frontdoor-keys.ts";

// Each domain account in an environment runs its own copy of a gateway its domains call, so the
// account is in the name, as in the network's.
export function gatewayStackName(
  environment: EnvironmentConfig,
  domainAccount: DomainAccountConfig,
  gateway: GatewayConfig,
): string {
  return `gateway-${environment.name}-${domainAccount.name}-${gateway.id}`;
}

/**
 * The secret a gateway reads, by ARN: an upstream's as config gives it, or a pattern for the one
 * its stack creates, whose ARN ends in six characters Secrets Manager chooses. The gateway's role
 * names it so.
 */
export function gatewaySecretArn(
  environment: EnvironmentConfig,
  domainAccount: DomainAccountConfig,
  gateway: GatewayConfig,
): string {
  if (gateway.secret !== "create") return gateway.secret;
  const name = gatewaySecretName(environment.name, gateway.id);
  return `arn:aws:secretsmanager:${NETWORK_REGION}:${domainAccount.account}:secret:${name}-??????`;
}

/**
 * The secret a gateway reads, as the network's endpoint names it: an upstream's by its ARN, or
 * every secret a gateway's stack creates in the domain account, by one pattern, so the endpoint's
 * policy doesn't grow with each gateway that has its own.
 */
export function endpointSecretArn(
  environment: EnvironmentConfig,
  domainAccount: DomainAccountConfig,
  gateway: GatewayConfig,
): string {
  if (gateway.secret !== "create") return gateway.secret;
  const pattern = gatewaySecretPattern(environment.name);
  return `arn:aws:secretsmanager:${NETWORK_REGION}:${domainAccount.account}:secret:${pattern}`;
}

interface GatewayStackProps {
  readonly environment: EnvironmentConfig;
  readonly domainAccount: DomainAccountConfig;
  readonly gateway: GatewayConfig;
  /** The bundle codegen wrote for the gateway. */
  readonly bundle: string;
  /** Each schedule codegen wrote in the gateway's manifest, with its bundle. */
  readonly schedules: readonly ScheduleBundle[];
}

// Each schedule in the manifest, with its entry in config. The two are written apart, the manifest
// from the gateway's configuration and the target in infra config, so each must name the other.
// A schedule may write only a secret the gateway's stack creates: an upstream's is the upstream's
// to change.
function deployedSchedules(
  gateway: GatewayConfig,
  schedules: readonly ScheduleBundle[],
): { schedule: ScheduleBundle; target: string }[] {
  const configured = gateway.schedules ?? {};
  const declared = new Set(schedules.map(({ name }) => name));
  for (const name of Object.keys(configured)) {
    if (!declared.has(name)) {
      throw new Error(
        `The ${gateway.id} gateway's config has a schedule, ${name}, that its configuration doesn't declare.`,
      );
    }
  }
  return schedules.map((schedule) => {
    const entry = Object.hasOwn(configured, schedule.name)
      ? configured[schedule.name]
      : undefined;
    if (entry === undefined) {
      throw new Error(
        `The ${gateway.id} gateway's schedule ${schedule.name} has no entry in config, to give its target.`,
      );
    }
    if (schedule.secret === "read-write" && gateway.secret !== "create") {
      throw new Error(
        `The ${gateway.id} gateway's schedule ${schedule.name} may write its secret, which only a secret the gateway's stack creates allows.`,
      );
    }
    return { schedule, target: entry.target };
  });
}

// A construct ID per schedule, from its name, which starts with a lowercase letter.
function scheduleId(name: string): string {
  return `Schedule${name.charAt(0).toUpperCase()}${name.slice(1)}`;
}

/**
 * One gateway's function, its role, its log group, and its secret if it has its own, in the domain
 * account whose network it runs in. A stack per gateway, so adding or removing one changes no
 * other.
 */
export class GatewayStack extends Stack {
  constructor(
    scope: Construct,
    {
      environment,
      domainAccount,
      gateway,
      bundle,
      schedules,
    }: GatewayStackProps,
  ) {
    super(scope, gatewayStackName(environment, domainAccount, gateway), {
      description: `Flex gateway ${gateway.id} in the ${environment.name} environment`,
      env: { account: domainAccount.account, region: NETWORK_REGION },
      // Deleting it would stop every domain's calls to the gateway's upstream.
      terminationProtection: true,
    });

    const roleName = gatewayRoleName(environment.name, gateway.id);
    const deployed = deployedSchedules(gateway, schedules);

    const endpointId = (service: string) =>
      StringParameter.valueForStringParameter(
        this,
        endpointIdParameterName(environment.name, service),
      );
    const secretsEndpointId = endpointId("secretsmanager");

    const secretArn =
      gateway.secret === "create"
        ? new GatewaySecret(this, "Secret", {
            secretName: gatewaySecretName(environment.name, gateway.id),
            readerArns: [
              roleArn(this, roleName),
              ...deployed
                .filter(({ schedule }) => schedule.secret !== "none")
                .map(({ schedule }) =>
                  roleArn(
                    this,
                    scheduleRoleName(
                      environment.name,
                      gateway.id,
                      schedule.name,
                    ),
                  ),
                ),
            ],
            endpointId: secretsEndpointId,
          }).secret.secretArn
        : gateway.secret;

    const keysTable = callerTokenPublicKeysTableArn(environment);
    // DynamoDB's endpoint has no private DNS, so the gateway is given its own name.
    const keysEndpoint = StringParameter.valueForStringParameter(
      this,
      endpointAddressParameterName(environment.name, "dynamodb"),
    );

    const upstream = upstreamAccess({
      secretArn: gatewaySecretArn(environment, domainAccount, gateway),
      upstreamSecret: gateway.secret !== "create",
      roleArns: gateway.roleArns,
      endpointIds: [secretsEndpointId, endpointId("sts")],
    });

    // A schedule runs in its gateway's placement, so it reaches what the gateway reaches.
    const placementSubnets = subnetIdsParameterName(
      environment.name,
      gateway.placement,
    );
    const placementGroup = securityGroupIdParameterName(
      environment.name,
      `${gateway.placement}-gateway`,
    );
    new GatewayFunction(this, "Gateway", {
      functionName: gatewayFunctionName(environment.name, gateway.id),
      roleName,
      logGroupName: gatewayLogGroupName(environment.name, gateway.id),
      bundle,
      environment: {
        FLEX_UPSTREAM_SECRET_ARN: secretArn,
        ...(gateway.target !== null && {
          FLEX_UPSTREAM_TARGET: gateway.target,
        }),
        FLEX_CALLER_TOKEN_KEYS_TABLE: keysTable,
        FLEX_CALLER_TOKEN_KEYS_ENDPOINT: keysEndpoint,
        FLEX_CALLER_TOKEN_AUDIENCE: callerTokenAudience(environment.name),
      },
      statements: [
        ...upstream.statements,
        // The edge's public keys, in the frontdoor account's table, whose policy lets this role
        // scan it too.
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["dynamodb:Scan"],
          resources: [keysTable],
        }),
      ],
      acknowledgements: upstream.acknowledgements,
      subnetIdsParameterName: placementSubnets,
      securityGroupIdParameterName: placementGroup,
      gatewayFunctions: gatewayFunctionPattern(environment.name),
    });

    for (const { schedule, target } of deployed) {
      const names = [environment.name, gateway.id, schedule.name] as const;
      const access = scheduleAccess({
        access: schedule.secret,
        secretArn: gatewaySecretArn(environment, domainAccount, gateway),
        upstreamSecret: gateway.secret !== "create",
        endpointId: secretsEndpointId,
      });
      new GatewaySchedule(this, scheduleId(schedule.name), {
        functionName: scheduleFunctionName(...names),
        roleName: scheduleRoleName(...names),
        schedulerRoleName: schedulerRoleName(...names),
        logGroupName: scheduleLogGroupName(...names),
        failedAlarmName: scheduleFailedAlarmName(...names),
        ...(schedule.daily && {
          missedAlarmName: scheduleMissedAlarmName(...names),
        }),
        description: schedule.description,
        scheduleExpression: schedule.schedule,
        timeout: Duration.seconds(schedule.timeoutSeconds),
        bundle: schedule.bundle,
        // Its own target alone: not the gateway's, nor anything of the caller token's.
        environment: {
          FLEX_SCHEDULE_TARGET: target,
          ...(schedule.secret !== "none" && {
            FLEX_UPSTREAM_SECRET_ARN: secretArn,
          }),
        },
        statements: access.statements,
        acknowledgements: access.acknowledgements,
        subnetIdsParameterName: placementSubnets,
        securityGroupIdParameterName: placementGroup,
        scheduleFunctions: scheduleFunctionPattern(environment.name),
      });
    }
  }
}
