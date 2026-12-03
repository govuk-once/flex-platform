import {
  edgeRoleName,
  JWKS_ORIGIN_HOST_PARAMETER,
  JwksFunction,
  JwksInvalidation,
  jwksOriginHostWriterLogGroupName,
  jwksRoleName,
  KeyRotation,
  keyRotationRoleName,
  publicKeysTableName,
  WrappingKey,
  wrappingKeyAliasName,
} from "@repo/frontdoor-infra";
import { SIGNING_KEY_REGION } from "@repo/frontdoor-shared";
import { CrossRegionParameters } from "@repo/infra-constructs";
import { Stack } from "aws-cdk-lib";
import type { Construct } from "constructs";

import type { EnvironmentConfig } from "../config/types.ts";
import { FRONTDOOR_REGION } from "./frontdoor.ts";

/** The kind of key this stack holds, which names its KMS key, its tables and key rotation. */
const SEALING_KIND = "sealing";

export function frontdoorSealingKeysStackName(
  environment: EnvironmentConfig,
): string {
  return `frontdoor-${environment.name}-sealing-keys`;
}

/**
 * The sealing keys: the KMS key that wraps their private keys, key rotation, which makes the keys
 * under it and keeps them in its two tables, and the JWKS function, which publishes the public
 * keys. One stack, in the frontdoor account, in the region the platform's keys are kept in.
 *
 * The edge unseals with the keys: its role is the private keys' one reader, and the one role that
 * decrypts with the KMS key. The public keys' one reader is the JWKS function's role.
 *
 * AWS generates the host of the function's URL here, and the distribution is in us-east-1, so the
 * stack writes the host to a parameter there for the frontdoor's stack to read.
 *
 * CloudFront keeps the key set, so the stack also holds the JWKS invalidation function, which the
 * public keys table's stream invokes when the keys change. The frontdoor's stack tells it which
 * distribution to invalidate, and lets its role do it.
 *
 * Protected from deletion, and the key and the tables are retained: without them, nothing sealed
 * to a key they hold could ever be opened.
 */
export class FrontdoorSealingKeysStack extends Stack {
  constructor(scope: Construct, environment: EnvironmentConfig) {
    super(scope, frontdoorSealingKeysStackName(environment), {
      description: `Flex front door's sealing keys for the ${environment.name} environment`,
      env: {
        account: environment.frontdoor.account,
        region: SIGNING_KEY_REGION,
      },
      terminationProtection: true,
    });

    const { account } = environment.frontdoor;
    // By the names the roles are created with: a policy names a role, never refers to it. The
    // edge's stack deploys after this one, and the other roles are made below.
    const roleArn = (name: string) => `arn:aws:iam::${account}:role/${name}`;
    // The edge's role, which reads the private keys and decrypts them to unseal.
    const edgeRoleArn = roleArn(edgeRoleName(environment.name));

    new WrappingKey(this, "SealingKey", {
      environment: environment.name,
      kind: SEALING_KIND,
      decryptRoleArns: [edgeRoleArn],
      rotationRoleArn: roleArn(
        keyRotationRoleName(environment.name, SEALING_KIND),
      ),
    });
    const rotation = new KeyRotation(this, "KeyRotation", {
      environment: environment.name,
      kind: SEALING_KIND,
      keyAlias: wrappingKeyAliasName(environment.name, SEALING_KIND),
      privateKeyReaderRoleArns: [edgeRoleArn],
      publicKeyReaderRoleArns: [roleArn(jwksRoleName(environment.name))],
      publicKeysStream: true,
    });
    const jwks = new JwksFunction(this, "Jwks", {
      environment: environment.name,
      publicKeysTableName: publicKeysTableName(environment.name, SEALING_KIND),
    });

    new JwksInvalidation(this, "JwksInvalidation", {
      environment: environment.name,
      publicKeys: rotation.publicKeys,
    });

    new CrossRegionParameters(this, "CrossRegion", {
      logGroupName: jwksOriginHostWriterLogGroupName(environment.name),
      parameters: {
        [FRONTDOOR_REGION]: { [JWKS_ORIGIN_HOST_PARAMETER]: jwks.urlHost },
      },
    });
  }
}
