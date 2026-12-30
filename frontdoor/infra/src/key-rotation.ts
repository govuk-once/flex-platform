import { buildKeyRotationFunction } from "@repo/frontdoor-key-rotation/build";
import { SIGNING_KEY_REGION } from "@repo/frontdoor-shared";
import {
  accountOf,
  functionSchedule,
  platformFunction,
  requireRegion,
  roleArn,
  tableArn,
  tablePolicy,
} from "@repo/infra-constructs";
import { KEY_ID_ATTRIBUTE } from "@repo/key-tables/item";
import { sortedNames } from "@repo/utils/sorted-names";
import { Duration, RemovalPolicy, Stack } from "aws-cdk-lib";
import {
  Alarm,
  ComparisonOperator,
  TreatMissingData,
} from "aws-cdk-lib/aws-cloudwatch";
import {
  AttributeType,
  BillingMode,
  StreamViewType,
  Table,
} from "aws-cdk-lib/aws-dynamodb";
import { AccountPrincipal, Effect, PolicyStatement } from "aws-cdk-lib/aws-iam";
import type { Function as LambdaFunction } from "aws-cdk-lib/aws-lambda";
import { Construct } from "constructs";

import { exactRoleArn } from "./exact-role-arn.ts";
import { KEY_KINDS, type KeyKind } from "./key-kinds.ts";
import {
  keyRotationAlarmName,
  keyRotationFunctionName,
  keyRotationLogGroupName,
  keyRotationMissedAlarmName,
  keyRotationRoleName,
  keyRotationScheduleRoleName,
  privateKeysTableName,
  publicKeysTableName,
} from "./names.ts";

/**
 * Often enough that a failed run is retried soon, and that a new environment's edge has a key
 * within minutes of its first deploy. A run with nothing due changes nothing.
 */
export const KEY_ROTATION_SCHEDULE = Duration.minutes(15);

// All a reader does, and all rotation does: a run reads both tables whole, and changes them in one
// transaction of puts and deletes, which is authorised as the actions within it.
const READER_ACTIONS = ["dynamodb:Scan"];
const ROTATION_ACTIONS = [
  "dynamodb:DeleteItem",
  "dynamodb:PutItem",
  "dynamodb:Scan",
];

export interface KeyRotationProps {
  readonly environment: string;
  /** The kind of key, which chooses its policy and names its tables. */
  readonly kind: KeyKind;
  /** The alias of the KMS key that wraps the kind's private keys, in this account. */
  readonly keyAlias: string;
  /**
   * The roles, by ARN, that may read the private keys besides rotation's own, in this account. Each
   * is named exactly: a pattern is refused.
   */
  readonly privateKeyReaderRoleArns: readonly string[];
  /**
   * The roles, by ARN, that may read the public keys, which may be in other accounts and may hold a
   * wildcard: in each account, a pattern every reader's role matches.
   */
  readonly publicKeyReaderRoleArns: readonly string[];
  /**
   * Whether the public keys table has a stream, for a function that acts when the keys change.
   * It carries each changed item's key ID and nothing else of the item, so it is no way to one.
   */
  readonly publicKeysStream?: boolean;
}

/**
 * The function that makes, schedules and removes one kind of key, on a schedule, and the two tables
 * it keeps them in. Only one copy runs at a time.
 *
 * Its role may make key pairs only under the kind's KMS key, found by alias, and bound to the
 * kind's purpose; have KMS encrypt one again under the same key, which proves it decrypts without
 * returning it; and read and change only its two tables.
 *
 * Each table's policy admits its readers to scan it, by their accounts, held to their roles by
 * condition, and is a `tablePolicy`: anything to a reader but a scan, and anything to rotation but
 * its scans, puts and deletes, is denied, and so is anything else to anyone but managing the
 * table. Both tables are kept, with their backups, when the stack goes: without them, no reader
 * has a key.
 */
export class KeyRotation extends Construct {
  public readonly function: LambdaFunction;
  public readonly privateKeys: Table;
  public readonly publicKeys: Table;
  /**
   * Runs that failed in two of the last three periods. It has no actions, so it notifies no one.
   * One failed run doesn't set it off: the next run is the retry.
   */
  public readonly failedRuns: Alarm;
  /** No run in the last three periods. It has no actions either. */
  public readonly missedRuns: Alarm;

  constructor(scope: Construct, id: string, props: KeyRotationProps) {
    super(scope, id);

    const stack = Stack.of(this);
    requireRegion(
      this,
      SIGNING_KEY_REGION,
      `Key rotation runs in ${SIGNING_KEY_REGION}, beside the signing key`,
    );
    const { environment, kind, keyAlias } = props;
    const { policy } = KEY_KINDS[kind];
    const { purpose } = policy;
    // As the docs name it, such as "caller token".
    const title = kind.replaceAll("-", " ");

    const rotationRole = roleArn(stack, keyRotationRoleName(environment, kind));
    const privateKeysTable = privateKeysTableName(environment, kind);
    const publicKeysTable = publicKeysTableName(environment, kind);
    const table = (
      id: string,
      tableName: string,
      readerRoleArns: readonly string[],
      stream = false,
    ) => {
      const readers = sortedNames(new Set(readerRoleArns));
      // By name, since the policy is part of the table, which can't name its own ARN.
      const arn = tableArn(stack, tableName);
      // By account, held to the roles by condition: a role named as a principal must exist when
      // the policy is written, and a reader's stack may deploy after this one.
      const admit =
        readers.length === 0
          ? []
          : [
              new PolicyStatement({
                sid: "AllowItsReadersToScan",
                effect: Effect.ALLOW,
                principals: sortedNames(new Set(readers.map(accountOf))).map(
                  (account) => new AccountPrincipal(account),
                ),
                actions: READER_ACTIONS,
                resources: [arn],
                conditions: { ArnLike: { "aws:PrincipalArn": readers } },
              }),
            ];
      return new Table(this, id, {
        tableName,
        partitionKey: { name: KEY_ID_ATTRIBUTE, type: AttributeType.STRING },
        billingMode: BillingMode.PAY_PER_REQUEST,
        pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
        deletionProtection: true,
        removalPolicy: RemovalPolicy.RETAIN,
        ...(stream && { stream: StreamViewType.KEYS_ONLY }),
        resourcePolicy: tablePolicy({
          tableArn: arn,
          roles: [
            {
              name: "KeyRotation",
              roleArns: [rotationRole],
              actions: ROTATION_ACTIONS,
            },
            { name: "Readers", roleArns: readers, actions: READER_ACTIONS },
          ],
          statements: admit,
        }),
      });
    };
    this.privateKeys = table(
      "PrivateKeys",
      privateKeysTable,
      props.privateKeyReaderRoleArns.map((arn) =>
        exactRoleArn(arn, "reads the private keys"),
      ),
    );
    this.publicKeys = table(
      "PublicKeys",
      publicKeysTable,
      props.publicKeyReaderRoleArns,
      props.publicKeysStream,
    );

    const kmsKey = stack.formatArn({
      service: "kms",
      resource: "key",
      resourceName: "*",
    });

    const { function: fn } = platformFunction(this, {
      functionName: keyRotationFunctionName(environment, kind),
      roleName: keyRotationRoleName(environment, kind),
      logGroupName: keyRotationLogGroupName(environment, kind),
      policyName: "KeyRotation",
      statements: [
        // KMS generates the key's ID, so it is found by its alias.
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["kms:GenerateDataKeyPairWithoutPlaintext"],
          resources: [kmsKey],
          conditions: {
            "ForAnyValue:StringEquals": { "kms:ResourceAliases": keyAlias },
            StringEquals: { "kms:EncryptionContext:purpose": purpose },
          },
        }),
        // No Decrypt: this is how rotation checks a key decrypts. Only onto the same key, so a
        // private key is never encrypted again under one that someone else can use.
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["kms:ReEncryptFrom", "kms:ReEncryptTo"],
          resources: [kmsKey],
          conditions: {
            "ForAnyValue:StringEquals": { "kms:ResourceAliases": keyAlias },
            StringEquals: { "kms:EncryptionContext:purpose": purpose },
            Bool: { "kms:ReEncryptOnSameKey": "true" },
          },
        }),
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ROTATION_ACTIONS,
          resources: [
            tableArn(stack, privateKeysTable),
            tableArn(stack, publicKeysTable),
          ],
        }),
      ],
      acknowledgements: [
        {
          id: `AwsSolutions-IAM5[Resource::${kmsKey}]`,
          reason:
            "KMS generates the key's ID, so the grant names its alias by condition, which holds it to the one key.",
        },
      ],
      code: buildKeyRotationFunction({
        policy,
        keyAlias,
        privateKeysTable,
        publicKeysTable,
      }),
      timeout: Duration.minutes(1),
      memorySize: 256,
      reservedConcurrentExecutions: 1,
    });
    this.function = fn;

    // Scheduler invokes the function with an event, which Lambda would run twice more if it failed.
    // An event kept waiting by a run under way, which takes a minute at most, still gets its run.
    fn.configureAsyncInvoke({
      retryAttempts: 0,
      maxEventAge: Duration.minutes(5),
    });

    functionSchedule(this, {
      scheduleId: "Scheduler",
      scheduleName: keyRotationFunctionName(environment, kind),
      description: `Runs the ${title} key rotation`,
      // The next run is the retry.
      scheduleExpression: `rate(${KEY_ROTATION_SCHEDULE.toMinutes()} minutes)`,
      function: this.function,
      roleName: keyRotationScheduleRoleName(environment, kind),
      // The function refuses an event with a field it doesn't know, as Scheduler's own has.
      input: {},
    });

    this.failedRuns = new Alarm(this, "FailedRuns", {
      alarmName: keyRotationAlarmName(environment, kind),
      alarmDescription: `The ${title} key rotation in ${environment} failed in two of the last three ${KEY_ROTATION_SCHEDULE.toMinutes()}-minute periods. See the ${title} page of the platform's docs, "When a run fails".`,
      metric: this.function.metricErrors({
        statistic: "Sum",
        period: KEY_ROTATION_SCHEDULE,
      }),
      threshold: 1,
      comparisonOperator: ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      // Two of three, since a run close to a period's edge can fall either side of it.
      evaluationPeriods: 3,
      datapointsToAlarm: 2,
      // Lambda publishes nothing for a period with no run, which the other alarm watches.
      treatMissingData: TreatMissingData.NOT_BREACHING,
    });

    // What the first can't see: a schedule that is disabled, one Scheduler can't invoke, and an
    // invocation Lambda throttles, none of which counts as a failed run.
    this.missedRuns = new Alarm(this, "MissedRuns", {
      alarmName: keyRotationMissedAlarmName(environment, kind),
      alarmDescription: `The ${title} key rotation in ${environment} hasn't run in the last three ${KEY_ROTATION_SCHEDULE.toMinutes()}-minute periods. See the ${title} page of the platform's docs, "When a run fails".`,
      metric: this.function.metricInvocations({
        statistic: "Sum",
        period: KEY_ROTATION_SCHEDULE,
      }),
      threshold: 1,
      comparisonOperator: ComparisonOperator.LESS_THAN_THRESHOLD,
      evaluationPeriods: 3,
      // Lambda publishes nothing for a period with no run.
      treatMissingData: TreatMissingData.BREACHING,
    });
  }
}
