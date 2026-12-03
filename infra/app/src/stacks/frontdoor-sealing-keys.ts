import {
  KeyRotation,
  keyRotationRoleName,
  WrappingKey,
  wrappingKeyAliasName,
} from "@repo/frontdoor-infra";
import { SIGNING_KEY_REGION } from "@repo/frontdoor-shared";
import { Stack } from "aws-cdk-lib";
import type { Construct } from "constructs";

import type { EnvironmentConfig } from "../config/types.ts";

/** The kind of key this stack holds, which names its KMS key, its tables and key rotation. */
const SEALING_KIND = "sealing";

export function frontdoorSealingKeysStackName(
  environment: EnvironmentConfig,
): string {
  return `frontdoor-${environment.name}-sealing-keys`;
}

/**
 * The sealing keys: the KMS key that wraps their private keys, and key rotation, which makes the
 * keys under it and keeps them in its two tables. One stack, in the frontdoor account, in the
 * region the platform's keys are kept in.
 *
 * Nothing reads the keys yet: no role may decrypt with the KMS key, and neither table has a
 * reader.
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
    // By the name the role is created with, below: a policy names a role, never refers to it.
    const roleArn = (name: string) => `arn:aws:iam::${account}:role/${name}`;

    new WrappingKey(this, "SealingKey", {
      environment: environment.name,
      kind: SEALING_KIND,
      decryptRoleArns: [],
      rotationRoleArn: roleArn(
        keyRotationRoleName(environment.name, SEALING_KIND),
      ),
    });
    new KeyRotation(this, "KeyRotation", {
      environment: environment.name,
      kind: SEALING_KIND,
      keyAlias: wrappingKeyAliasName(environment.name, SEALING_KIND),
      privateKeyReaderRoleArns: [],
      publicKeyReaderRoleArns: [],
    });
  }
}
