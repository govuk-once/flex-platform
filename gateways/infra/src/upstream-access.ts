import type { RoleStatements } from "@repo/infra-constructs";
import type { Acknowledgment } from "aws-cdk-lib";
import { Effect, PolicyStatement } from "aws-cdk-lib/aws-iam";

export interface UpstreamAccessProps {
  /** The secret the gateway reads, by ARN, or by a pattern for one Secrets Manager names. */
  readonly secretArn: string;
  /** Whether an upstream holds the secret, encrypted with a key of its own. */
  readonly upstreamSecret: boolean;
  /** The roles it assumes to sign as, by ARN. */
  readonly roleArns: readonly string[];
  /** The network's `secretsmanager` and `sts` endpoints, by ID. */
  readonly endpointIds: readonly string[];
}

/**
 * What a gateway's role may do to reach its upstream: read its own secret, and assume its
 * upstream's roles, each only through the network's endpoints. The deny refuses the same calls by
 * any other way, through NAT or from outside AWS with the role's credentials, so no other grant can
 * open them.
 */
export function upstreamAccess(props: UpstreamAccessProps): RoleStatements {
  const statements = [
    new PolicyStatement({
      effect: Effect.ALLOW,
      actions: ["secretsmanager:GetSecretValue"],
      resources: [props.secretArn],
    }),
    new PolicyStatement({
      effect: Effect.DENY,
      actions: ["secretsmanager:GetSecretValue", "sts:AssumeRole"],
      resources: ["*"],
      conditions: {
        StringNotEquals: { "aws:SourceVpce": [...props.endpointIds] },
      },
    }),
  ];

  const acknowledgements: Acknowledgment[] = [];
  if (props.upstreamSecret) {
    const decrypt = upstreamKeyDecrypt(props.secretArn);
    statements.push(...decrypt.statements);
    acknowledgements.push(...decrypt.acknowledgements);
  }
  if (props.roleArns.length > 0) {
    statements.push(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["sts:AssumeRole"],
        resources: [...props.roleArns],
      }),
    );
  }

  return { statements, acknowledgements };
}

// An upstream's secret is encrypted with a key of its own, which Secrets Manager uses as the
// caller. Secrets Manager names the secret it decrypts in the encryption context, so the grant
// covers this secret alone, whichever of the upstream's keys encrypts it, and keeps working if the
// upstream changes the key. A secret of the gateway's own uses the account's key for Secrets
// Manager.
export function upstreamKeyDecrypt(secretArn: string): RoleStatements {
  const [region, account] = regionAndAccountOf(secretArn);
  const anyUpstreamKey = `arn:aws:kms:${region}:${account}:key/*`;
  return {
    statements: [
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["kms:Decrypt"],
        resources: [anyUpstreamKey],
        conditions: {
          StringEquals: {
            "kms:ViaService": `secretsmanager.${region}.amazonaws.com`,
            "kms:EncryptionContext:SecretARN": secretArn,
          },
        },
      }),
    ],
    acknowledgements: [
      {
        id: `AwsSolutions-IAM5[Resource::${anyUpstreamKey}]`,
        reason:
          "The upstream chooses the key and may change it, so the grant names its secret by encryption context, which holds it to decrypting that one secret through Secrets Manager.",
      },
    ],
  };
}

// A secret's ARN names its region, which is the gateway's: Secrets Manager has no cross-region
// endpoint. Its account is the upstream's, whose key encrypts it.
function regionAndAccountOf(arn: string): [string, string] {
  const [, , , region, account] = arn.split(":");
  if (region === undefined || region === "") {
    throw new Error(`The secret ARN ${arn} names no region.`);
  }
  if (account === undefined || account === "") {
    throw new Error(`The secret ARN ${arn} names no account.`);
  }
  return [region, account];
}
