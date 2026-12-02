import { callerTokenAudience } from "@repo/frontdoor-shared";
import {
  gatewayFunctionName,
  gatewayMockFunctionName,
} from "@repo/gateway-core";
import {
  GatewayFunction,
  gatewayFunctionPattern,
  gatewayLogGroupName,
  gatewayMockLogGroupName,
  gatewayMockRoleName,
  gatewayRoleName,
  GatewaySecret,
  gatewaySecretName,
  gatewaySecretPattern,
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
import { Stack } from "aws-cdk-lib";
import { Effect, PolicyStatement } from "aws-cdk-lib/aws-iam";
import { StringParameter } from "aws-cdk-lib/aws-ssm";
import type { Construct } from "constructs";

import type {
  DomainAccountConfig,
  EnvironmentConfig,
  GatewayConfig,
} from "../config/types.ts";
import type { GatewayBundles } from "../gateway-bundle.ts";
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
  /** The bundles codegen wrote for the gateway and its mock. */
  readonly bundles: GatewayBundles;
}

/**
 * One gateway's function, its role, its log group, and its secret if it has its own, in the domain
 * account whose network it runs in, with its mock beside it. A stack per gateway, so adding or
 * removing one changes no other.
 */
export class GatewayStack extends Stack {
  constructor(
    scope: Construct,
    { environment, domainAccount, gateway, bundles }: GatewayStackProps,
  ) {
    super(scope, gatewayStackName(environment, domainAccount, gateway), {
      description: `Flex gateway ${gateway.id} in the ${environment.name} environment`,
      env: { account: domainAccount.account, region: NETWORK_REGION },
      // Deleting it would stop every domain's calls to the gateway's upstream.
      terminationProtection: true,
    });

    const roleName = gatewayRoleName(environment.name, gateway.id);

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
            readerArn: roleArn(this, roleName),
            endpointId: secretsEndpointId,
          }).secret.secretArn
        : gateway.secret;

    const keysTable = callerTokenPublicKeysTableArn(environment);
    // DynamoDB's endpoint has no private DNS, so the gateway is given its own name.
    const keysEndpoint = StringParameter.valueForStringParameter(
      this,
      endpointAddressParameterName(environment.name, "dynamodb"),
    );
    const callerToken = {
      FLEX_CALLER_TOKEN_KEYS_TABLE: keysTable,
      FLEX_CALLER_TOKEN_KEYS_ENDPOINT: keysEndpoint,
      FLEX_CALLER_TOKEN_AUDIENCE: callerTokenAudience(environment.name),
    };
    // The edge's public keys, in the frontdoor account's table, whose policy lets this role scan it
    // too. A statement for each role.
    const readKeys = () =>
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["dynamodb:Scan"],
        resources: [keysTable],
      });

    const upstream = upstreamAccess({
      secretArn: gatewaySecretArn(environment, domainAccount, gateway),
      upstreamSecret: gateway.secret !== "create",
      roleArns: gateway.roleArns,
      endpointIds: [secretsEndpointId, endpointId("sts")],
    });

    new GatewayFunction(this, "Gateway", {
      createFunction: true,
      functionName: gatewayFunctionName(environment.name, gateway.id),
      roleName,
      logGroupName: gatewayLogGroupName(environment.name, gateway.id),
      bundle: bundles.gateway,
      environment: {
        FLEX_UPSTREAM_SECRET_ARN: secretArn,
        ...(gateway.target !== null && {
          FLEX_UPSTREAM_TARGET: gateway.target,
        }),
        ...callerToken,
      },
      statements: [...upstream.statements, readKeys()],
      acknowledgements: upstream.acknowledgements,
      subnetIdsParameterName: subnetIdsParameterName(
        environment.name,
        gateway.placement,
      ),
      securityGroupIdParameterName: securityGroupIdParameterName(
        environment.name,
        `${gateway.placement}-gateway`,
      ),
      gatewayFunctions: gatewayFunctionPattern(environment.name),
    });

    // The gateway's runtime answering from its fixtures, for test users. It reads no secret and
    // reaches no upstream, so it runs isolated whatever the gateway's placement, and needs only the
    // caller token's keys. Its log group and role are here in every environment, and its function
    // only in one with mock gateways.
    new GatewayFunction(this, "Mock", {
      createFunction: environment.testing?.mockGateways === true,
      functionName: gatewayMockFunctionName(environment.name, gateway.id),
      roleName: gatewayMockRoleName(environment.name, gateway.id),
      logGroupName: gatewayMockLogGroupName(environment.name, gateway.id),
      bundle: bundles.mock,
      environment: callerToken,
      statements: [readKeys()],
      acknowledgements: [],
      subnetIdsParameterName: subnetIdsParameterName(
        environment.name,
        "isolated",
      ),
      securityGroupIdParameterName: securityGroupIdParameterName(
        environment.name,
        "isolated-gateway",
      ),
      gatewayFunctions: gatewayFunctionPattern(environment.name),
    });
  }
}
