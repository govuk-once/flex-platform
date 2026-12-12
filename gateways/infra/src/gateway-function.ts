import { GATEWAY_FUNCTION_ALIAS } from "@repo/gateway-core";
import { type Acknowledgment, Duration } from "aws-cdk-lib";
import type { PolicyStatement, Role } from "aws-cdk-lib/aws-iam";
import { Alias, type Function, type IVersion } from "aws-cdk-lib/aws-lambda";
import { Construct } from "constructs";

import { ASYNC_INVOKE, placedFunction } from "./placed-function.ts";

// A domain answers within API Gateway's 29 seconds, so no gateway call it makes can be given
// longer. The client's own deadline is what normally ends a call first.
const TIMEOUT = Duration.seconds(28);

export interface GatewayFunctionProps {
  readonly functionName: string;
  readonly roleName: string;
  readonly logGroupName: string;
  /** The bundle codegen writes, `.gen/runtime/bundle.mjs` in the gateway's package. */
  readonly bundle: string;
  readonly environment: Readonly<Record<string, string>>;
  /** What the function may do beyond writing its logs and running in its subnets. */
  readonly statements: readonly PolicyStatement[];
  /** cdk-nag's findings on those statements' wildcards, acknowledged with the reason for each. */
  readonly acknowledgements: readonly Acknowledgment[];
  /** Its placement's subnets, by the parameter the network writes their IDs to. */
  readonly subnetIdsParameterName: string;
  /** Its placement's security group, by the parameter the network writes its ID to. */
  readonly securityGroupIdParameterName: string;
  /** Every gateway's function, as a name pattern such as `gateway-dev-*`. */
  readonly gatewayFunctions: string;
}

/**
 * A gateway's function, the role it runs as, and its log group, or a gateway's mock's. The stack
 * owns the function's code, its version and the alias every client invokes, so a gateway is only
 * ever released by deploying its stack. The alias moves to a version only once the version exists,
 * so no call meets new code with old configuration.
 *
 * The role may write only to its own log group, and the function runs in its placement's subnets
 * and security group, which the network writes to SSM.
 */
export class GatewayFunction extends Construct {
  public readonly function: Function;
  public readonly role: Role;
  public readonly alias: Alias;

  constructor(scope: Construct, id: string, props: GatewayFunctionProps) {
    super(scope, id);

    const placed = placedFunction(this, {
      functionName: props.functionName,
      roleName: props.roleName,
      logGroupName: props.logGroupName,
      bundle: props.bundle,
      timeout: TIMEOUT,
      environment: props.environment,
      statements: props.statements,
      acknowledgements: props.acknowledgements,
      subnetIdsParameterName: props.subnetIdsParameterName,
      securityGroupIdParameterName: props.securityGroupIdParameterName,
      functions: props.gatewayFunctions,
    });
    this.function = placed.function;
    this.role = placed.role;

    // The client invokes a gateway and waits, but nothing holds a role that may invoke to that.
    // Lambda would run an invoke sent as an event again when it fails, twice, for up to six hours,
    // and so send an upstream write the first run had made again. The function, each version and
    // the alias each hold their own setting, so the alias is given it as the function and its
    // versions are.
    this.alias = new Alias(this, "Live", {
      aliasName: GATEWAY_FUNCTION_ALIAS,
      // CDK declares a version's role optional where IVersion requires it, which only
      // exactOptionalPropertyTypes notices.
      version: this.function.currentVersion as IVersion,
      ...ASYNC_INVOKE,
    });
  }
}
