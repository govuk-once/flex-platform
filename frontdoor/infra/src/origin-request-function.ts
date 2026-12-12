import {
  type MockGatewaysConfig,
  type OriginRequestConfig,
  SIGNING_REGION,
} from "@repo/frontdoor-origin-request";
import {
  buildOriginRequestFunction,
  HANDLER,
} from "@repo/frontdoor-origin-request/build";
import {
  SIGNING_KEY_PURPOSE,
  SIGNING_KEY_REGION,
  type TrustedIssuer,
} from "@repo/frontdoor-shared";
import { SEALING_KEY_PURPOSE } from "@repo/frontdoor-shared/sealed-value";
import { bundledCode, requireRegion, tableArn } from "@repo/infra-constructs";
import { callerTokenAudience } from "@repo/platform-contract/caller-token";
import {
  ArnFormat,
  Duration,
  RemovalPolicy,
  Stack,
  Validations,
} from "aws-cdk-lib";
import {
  CompositePrincipal,
  Effect,
  ManagedPolicy,
  PolicyDocument,
  PolicyStatement,
  Role,
  ServicePrincipal,
} from "aws-cdk-lib/aws-iam";
import {
  Architecture,
  Function as LambdaFunction,
  Runtime,
  type Version,
} from "aws-cdk-lib/aws-lambda";
import { LogGroup } from "aws-cdk-lib/aws-logs";
import { Construct } from "constructs";

import type { KeyKind } from "./key-kinds.ts";
import {
  edgeRoleName,
  ORIGIN_REQUEST_LOG_REGION,
  originRequestFunctionName,
  originRequestLogGroupName,
  originRequestLogsPolicyName,
  privateKeysTableName,
  pushIdSecretName,
  wrappingKeyAliasName,
} from "./names.ts";

/** The kind of key the edge signs the caller token with, whose tables it reads. */
const CALLER_TOKEN_KIND: KeyKind = "caller-token";

/** The kind of key the edge unseals a sealed value with. */
const SEALING_KIND: KeyKind = "sealing";

/**
 * Lambda gives CPU in proportion to memory, which speeds the cold path (the key fetch, TLS) and
 * the signature check. A full vCPU, at 1,769 MB, is the room left to grow.
 */
export const ORIGIN_REQUEST_MEMORY_MB = 1024;

/** The key fetch's worst case is about 6 seconds; Lambda@Edge allows 30 at origin request. */
export const ORIGIN_REQUEST_TIMEOUT = Duration.seconds(10);

export interface OriginRequestFunctionProps {
  readonly environment: string;
  /** The user pools and app clients whose tokens the function verifies. */
  readonly issuers: readonly TrustedIssuer[];
  /** Each domain's API host, by domain name. A domain with no entry is a 404. */
  readonly routes: OriginRequestConfig["routes"];
  /** The accounts whose APIs the function may call: the environment's domain accounts. */
  readonly apiAccounts: readonly string[];
  /** Who may choose mock gateways, and which, or `null` where the environment has none. */
  readonly mockGateways: MockGatewaysConfig | null;
}

/**
 * The Lambda@Edge function that verifies each request's token, with an environment's issuers
 * baked in, and its role. It signs the caller token and unseals a sealed value, so the role reads
 * both kinds of private key.
 *
 * Each copy logs in the region it ran in, to the group the function names. The role may write
 * only to that group in `ORIGIN_REQUEST_LOG_REGION`, through the policy the group's own stack
 * provides, so no copy creates a log group or writes anywhere else.
 *
 * The function and its versions are retained: Lambda refuses to delete a version until CloudFront
 * has removed its copies, hours after it is detached.
 */
export class OriginRequestFunction extends Construct {
  public readonly function: LambdaFunction;
  /** The numbered version the distribution runs. */
  public readonly version: Version;
  public readonly role: Role;

  constructor(scope: Construct, id: string, props: OriginRequestFunctionProps) {
    super(scope, id);

    const stack = Stack.of(this);
    requireRegion(
      this,
      "us-east-1",
      "A Lambda@Edge function must be created in us-east-1",
    );

    const logGroupName = originRequestLogGroupName(props.environment);
    // Its permissions: the policy the log group's stack provides, attached by name, and calling
    // the domain APIs, whose IDs are generated, so the grant is by account.
    const apis = props.apiAccounts.map((account) =>
      stack.formatArn({
        service: "execute-api",
        region: SIGNING_REGION,
        account,
        resource: "*",
      }),
    );
    // Each kind of private key the edge reads: its table, and its KMS key, found by alias, since
    // KMS generates the key's ID, and only for that kind's purpose. The caller token's, which it
    // signs with, and the sealing keys, which it unseals with.
    const environment = props.environment;
    const privateKeysTable = privateKeysTableName(
      environment,
      CALLER_TOKEN_KIND,
    );
    const sealingPrivateKeysTable = privateKeysTableName(
      environment,
      SEALING_KIND,
    );
    const anyKmsKey = stack.formatArn({
      service: "kms",
      region: SIGNING_KEY_REGION,
      resource: "key",
      resourceName: "*",
    });
    const privateKeys = (kind: KeyKind, purpose: string) => [
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["dynamodb:Scan"],
        resources: [
          tableArn(
            stack,
            privateKeysTableName(environment, kind),
            SIGNING_KEY_REGION,
          ),
        ],
      }),
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["kms:Decrypt"],
        resources: [anyKmsKey],
        conditions: {
          "ForAnyValue:StringEquals": {
            "kms:ResourceAliases": wrappingKeyAliasName(environment, kind),
          },
          StringEquals: { "kms:EncryptionContext:purpose": purpose },
        },
      }),
    ];
    const statements = [
      ...privateKeys(CALLER_TOKEN_KIND, SIGNING_KEY_PURPOSE),
      ...privateKeys(SEALING_KIND, SEALING_KEY_PURPOSE),
      // The push ID's secret. Secrets Manager ends its ARN in six characters of its own, and
      // encrypts it with the account's key for Secrets Manager, which needs no grant.
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["secretsmanager:GetSecretValue"],
        resources: [
          stack.formatArn({
            service: "secretsmanager",
            region: SIGNING_KEY_REGION,
            resource: "secret",
            resourceName: `${pushIdSecretName(environment)}-??????`,
            arnFormat: ArnFormat.COLON_RESOURCE_NAME,
          }),
        ],
      }),
      ...(apis.length === 0
        ? []
        : [
            new PolicyStatement({
              effect: Effect.ALLOW,
              actions: ["execute-api:Invoke"],
              resources: apis,
            }),
          ]),
    ];
    this.role = new Role(this, "Role", {
      roleName: edgeRoleName(props.environment),
      assumedBy: new CompositePrincipal(
        new ServicePrincipal("lambda.amazonaws.com"),
        new ServicePrincipal("edgelambda.amazonaws.com"),
      ),
      managedPolicies: [
        ManagedPolicy.fromManagedPolicyName(
          this,
          "LogsPolicy",
          originRequestLogsPolicyName(
            props.environment,
            ORIGIN_REQUEST_LOG_REGION,
          ),
        ),
      ],
      inlinePolicies: { Edge: new PolicyDocument({ statements }) },
    });
    Validations.of(this.role).acknowledge({
      id: `AwsSolutions-IAM5[Resource::${anyKmsKey}]`,
      reason:
        "KMS generates a key's ID, so each grant names its key's alias by condition, which holds it to the one key.",
    });
    for (const api of apis) {
      Validations.of(this.role).acknowledge({
        id: `AwsSolutions-IAM5[Resource::${api}]`,
        reason:
          "API Gateway generates each domain API's ID, so config can name the account but not the API. Each API's resource policy names this role.",
      });
    }

    this.function = new LambdaFunction(this, "Function", {
      functionName: originRequestFunctionName(props.environment),
      runtime: Runtime.NODEJS_26_X,
      architecture: Architecture.X86_64,
      handler: HANDLER,
      // 45 KB is too large for inline code.
      code: bundledCode(
        buildOriginRequestFunction({
          issuers: props.issuers,
          routes: props.routes,
          callerTokenAudience: callerTokenAudience(environment),
          privateKeysTable,
          sealingPrivateKeysTable,
          pushIdSecret: pushIdSecretName(environment),
          mockGateways: props.mockGateways,
        }),
      ),
      memorySize: ORIGIN_REQUEST_MEMORY_MB,
      timeout: ORIGIN_REQUEST_TIMEOUT,
      role: this.role,
      // Referenced, never created: the group in us-east-1 doesn't exist.
      logGroup: LogGroup.fromLogGroupName(this, "Logs", logGroupName),
      currentVersionOptions: { removalPolicy: RemovalPolicy.RETAIN },
    });
    this.function.applyRemovalPolicy(RemovalPolicy.RETAIN);
    this.version = this.function.currentVersion;
  }
}
