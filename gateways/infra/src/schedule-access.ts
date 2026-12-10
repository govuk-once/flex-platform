import type { RoleStatements } from "@repo/infra-constructs";
import { Effect, PolicyStatement } from "aws-cdk-lib/aws-iam";

import { upstreamKeyDecrypt } from "./upstream-access.ts";

export interface ScheduleAccessProps {
  /** What the schedule's entry grants its script. */
  readonly access: "none" | "read" | "read-write";
  /** The gateway's secret, by ARN, or by a pattern for one Secrets Manager names. */
  readonly secretArn: string;
  /** Whether an upstream holds the secret, encrypted with a key of its own. */
  readonly upstreamSecret: boolean;
  /** The network's `secretsmanager` endpoint, by ID. */
  readonly endpointId: string;
}

/**
 * What a schedule's role may do with its gateway's secret: nothing, read it, or read and write
 * it, each only through the network's endpoint. The deny refuses both calls by any other way,
 * through NAT or from outside AWS with the role's credentials, whatever the role is allowed, so no
 * other grant can open them. A schedule writes only a secret its gateway's stack creates, which
 * the stack checks, so a write needs no grant on an upstream's key.
 */
export function scheduleAccess(props: ScheduleAccessProps): RoleStatements {
  if (props.access === "none") return { statements: [], acknowledgements: [] };
  if (props.access === "read-write" && props.upstreamSecret) {
    throw new Error(
      "A schedule may write only a secret its gateway's stack creates.",
    );
  }

  const statements = [
    new PolicyStatement({
      effect: Effect.ALLOW,
      actions: [
        "secretsmanager:GetSecretValue",
        ...(props.access === "read-write"
          ? ["secretsmanager:PutSecretValue"]
          : []),
      ],
      resources: [props.secretArn],
    }),
    new PolicyStatement({
      effect: Effect.DENY,
      actions: [
        "secretsmanager:GetSecretValue",
        "secretsmanager:PutSecretValue",
      ],
      resources: ["*"],
      conditions: {
        StringNotEquals: { "aws:SourceVpce": props.endpointId },
      },
    }),
  ];
  if (!props.upstreamSecret) return { statements, acknowledgements: [] };

  const decrypt = upstreamKeyDecrypt(props.secretArn);
  return {
    statements: [...statements, ...decrypt.statements],
    acknowledgements: decrypt.acknowledgements,
  };
}
