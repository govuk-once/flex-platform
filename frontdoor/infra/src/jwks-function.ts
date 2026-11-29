import { buildJwksFunction } from "@repo/frontdoor-jwks/build";
import {
  cloudFrontFunctionUrl,
  platformFunction,
  tableArn,
} from "@repo/infra-constructs";
import { Duration } from "aws-cdk-lib";
import { Effect, PolicyStatement, type Role } from "aws-cdk-lib/aws-iam";
import type { Function as LambdaFunction } from "aws-cdk-lib/aws-lambda";
import { Construct } from "constructs";

import { jwksFunctionName, jwksLogGroupName, jwksRoleName } from "./names.ts";

/**
 * How many requests the function serves at once. Lambda answers 429 to one more. CloudFront keeps
 * a good answer for an hour, so the function is asked only as often as its copies expire, and
 * this bounds what a flood of requests while it is failing can run.
 */
export const JWKS_CONCURRENCY = 10;

export interface JwksFunctionProps {
  readonly environment: string;
  /** The table of public keys the function publishes, in this stack's account and region. */
  readonly publicKeysTableName: string;
}

/**
 * The function that publishes a kind of key's public keys as a JWK set, and the URL CloudFront
 * reaches it at. It reads the table on every request, and answers with the keys in use.
 *
 * Its role may scan that one table and write to its own log group, and nothing else. The URL
 * admits CloudFront alone from outside the account (see `cloudFrontFunctionUrl`). What it answers
 * with is public, so it checks nothing of a request.
 */
export class JwksFunction extends Construct {
  public readonly function: LambdaFunction;
  /** The role the function runs as, which the table's policy names as a reader. */
  public readonly role: Role;
  /** The function URL's host, which AWS generates. */
  public readonly urlHost: string;

  constructor(scope: Construct, id: string, props: JwksFunctionProps) {
    super(scope, id);

    const { environment, publicKeysTableName } = props;

    const { function: fn, role } = platformFunction(this, {
      functionName: jwksFunctionName(environment),
      roleName: jwksRoleName(environment),
      logGroupName: jwksLogGroupName(environment),
      policyName: "Jwks",
      statements: [
        // By name: the table's policy names this role, so neither refers to the other.
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["dynamodb:Scan"],
          resources: [tableArn(this, publicKeysTableName)],
        }),
      ],
      // The bundle is per environment, so it's built at synth.
      code: buildJwksFunction({ publicKeysTable: publicKeysTableName }),
      // Longer than both tries at the table take, so a read that fails is the function's own
      // answer, never Lambda's.
      timeout: Duration.seconds(10),
      memorySize: 256,
      reservedConcurrentExecutions: JWKS_CONCURRENCY,
    });
    this.function = fn;
    this.role = role;

    this.urlHost = cloudFrontFunctionUrl(this.function);
  }
}
