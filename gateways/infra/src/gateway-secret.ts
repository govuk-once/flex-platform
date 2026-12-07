import { RemovalPolicy, Validations } from "aws-cdk-lib";
import { AnyPrincipal, Effect, PolicyStatement } from "aws-cdk-lib/aws-iam";
import { type CfnSecret, Secret } from "aws-cdk-lib/aws-secretsmanager";
import { Construct } from "constructs";

export interface GatewaySecretProps {
  readonly secretName: string;
  /** The roles that read it: the gateway's, and each of its schedules' that has access. */
  readonly readerArns: readonly string[];
  /** The network's `secretsmanager` endpoint, by ID. */
  readonly endpointId: string;
}

/**
 * A gateway's own secret, for an upstream that doesn't hold one. It is created empty, and a person
 * puts its value: a gateway whose secret has none fails as it starts. Only the gateway's role, and
 * its schedules' roles that have access, may read it, and only through the network's endpoint,
 * whatever any other policy allows. It is retained, since it holds what a person put.
 *
 * Its policy says nothing of a write: a person puts the first value, and a schedule's role is held
 * to writing through the endpoint by its own policy and the endpoint's.
 */
export class GatewaySecret extends Construct {
  public readonly secret: Secret;

  constructor(scope: Construct, id: string, props: GatewaySecretProps) {
    super(scope, id);

    this.secret = new Secret(this, "Secret", {
      secretName: props.secretName,
      description: "The gateway's credentials, which a person puts",
      removalPolicy: RemovalPolicy.RETAIN,
    });
    // CDK otherwise generates a password as its value. The value is a JSON object of the fields
    // the gateway's configuration names, which nothing here can know.
    (this.secret.node.defaultChild as CfnSecret).addPropertyDeletionOverride(
      "GenerateSecretString",
    );

    this.secret.addToResourcePolicy(
      new PolicyStatement({
        effect: Effect.DENY,
        principals: [new AnyPrincipal()],
        actions: ["secretsmanager:GetSecretValue"],
        resources: ["*"],
        conditions: {
          StringNotEquals: { "aws:PrincipalArn": [...props.readerArns] },
        },
      }),
    );
    // The role's own policy refuses a read made any other way than the endpoint. The secret
    // refuses it too, so the role's credentials read nothing from outside the network even if
    // that policy is changed. A statement of its own, since one statement's conditions must all
    // hold for it to refuse.
    this.secret.addToResourcePolicy(
      new PolicyStatement({
        effect: Effect.DENY,
        principals: [new AnyPrincipal()],
        actions: ["secretsmanager:GetSecretValue"],
        resources: ["*"],
        conditions: {
          StringNotEquals: { "aws:SourceVpce": props.endpointId },
        },
      }),
    );

    Validations.of(this.secret).acknowledge({
      id: "AwsSolutions-SMG4",
      reason:
        "Rotation depends on the upstream, and is a gateway schedule's to do, not a rotation Secrets Manager can schedule alone.",
    });
  }
}
