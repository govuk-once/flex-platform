import {
  cloudFrontFunctionUrl,
  platformFunction,
  requireRegion,
} from "@repo/infra-constructs";
import type { CiDomain, CiEnvironment } from "@repo/shared-ci";
import { buildCiFunction } from "@repo/shared-ci/build";
import { bundleKey } from "@repo/shared-common";
import { Duration, Stack } from "aws-cdk-lib";
import type { Role } from "aws-cdk-lib/aws-iam";
import { PolicyStatement } from "aws-cdk-lib/aws-iam";
import type { Function as LambdaFunction } from "aws-cdk-lib/aws-lambda";
import { Construct } from "constructs";

import { ARTEFACT_RECORDER_ACTIONS } from "./artefact-table.ts";
import {
  CI_FUNCTION_NAME,
  CI_LOG_GROUP_NAME,
  ciAudience,
  PIPELINE_TOKEN_ISSUER,
  PIPELINE_TOKEN_KEYS_URI,
  SHARED_REGION,
} from "./names.ts";
import { RELEASE_RECORDER_ACTIONS } from "./release-table.ts";

/**
 * How many requests the function serves at once. Lambda answers 429 to one more, which a pipeline
 * tries again.
 */
export const CI_CONCURRENCY = 20;

/**
 * Lambda gives a function CPU in proportion to its memory, and one whole vCPU at this much. Node
 * runs the handler on one thread, so more would buy nothing, and less would slow verifying a
 * token's signature.
 */
export const CI_MEMORY_MB = 1769;

/** What the function does in the test user pool: make a user, and give it its password. */
export const TEST_USER_MAKER_ACTIONS = [
  "cognito-idp:AdminCreateUser",
  "cognito-idp:AdminSetUserPassword",
];

export interface CiFunctionProps {
  /** The shared account's zone, whose apex the pipeline API answers at. */
  readonly zoneName: string;
  /**
   * Each environment of the stage, whether pipelines upload there, the domains it hosts, and
   * where it trusts test users.
   */
  readonly environments: readonly CiEnvironment[];
  /** Each of the stage's domains that has a repository, and GitHub's IDs for it. */
  readonly domains: readonly CiDomain[];
  /** The bucket uploads go to, in this stack's account and region. */
  readonly codeBucketName: string;
  /** The queue a release is put on, by the address the function is built with and by ARN. */
  readonly releaseQueue: { readonly url: string; readonly arn: string };
  /** The table each release is recorded in, by the name the function is built with and by ARN. */
  readonly releaseTable: { readonly name: string; readonly arn: string };
  /** The table each uploaded version is recorded in, by name and by ARN, as above. */
  readonly artefactTable: { readonly name: string; readonly arn: string };
}

/**
 * The pipeline API's function, and the URL CloudFront reaches it at. The function is built with
 * who may release what: the token's issuer and audience, and each domain's repository.
 *
 * Its role may write a bundle's key in the code bucket: it signs each upload a pipeline makes, and
 * a signature carries no more than the signer's own permission. It may never read a bundle, only
 * the tags of one, which hold what GuardDuty's scan found. It may record each version a pipeline
 * uploads and read one back, look for a bundle by listing its key, to release only one that was
 * uploaded, put a release on the release worker's queue, read how a release went, and find the
 * newest release recorded released, to answer what a release would do. Where an
 * environment trusts test users, it may make them in the stage's test user pool.
 *
 * The URL admits CloudFront alone from outside the account (see `cloudFrontFunctionUrl`). The
 * function relies on the token it verifies, never on where a request came from.
 */
export class CiFunction extends Construct {
  public readonly function: LambdaFunction;
  /** The role the function runs as, and so signs uploads as. */
  public readonly role: Role;
  /** The function URL's host, which AWS generates. */
  public readonly urlHost: string;

  constructor(scope: Construct, id: string, props: CiFunctionProps) {
    super(scope, id);

    const stack = Stack.of(this);
    requireRegion(
      this,
      SHARED_REGION,
      `The pipeline API's function runs in ${SHARED_REGION}`,
    );

    // Every key a bundle can have: any domain's, any hash. The function signs only the key of
    // the domain a pipeline is allowed for.
    const bundles = stack.formatArn({
      service: "s3",
      region: "",
      account: "",
      resource: props.codeBucketName,
      resourceName: bundleKey("*", "*"),
    });
    const bucket = stack.formatArn({
      service: "s3",
      region: "",
      account: "",
      resource: props.codeBucketName,
    });
    // Bucket names are global, so each grant names the account that owns the bucket too.
    const ownBucket = {
      StringEquals: { "aws:ResourceAccount": stack.account },
    };
    // The stage's test user pool, which every environment that trusts test users names: one, by
    // config's checks, or none.
    const testUserPools = [
      ...new Set(
        props.environments.flatMap(({ testing }) =>
          testing === null ? [] : [testing.userPoolId],
        ),
      ),
    ].map((userPoolId) =>
      stack.formatArn({
        service: "cognito-idp",
        resource: "userpool",
        resourceName: userPoolId,
      }),
    );
    const built = platformFunction(this, {
      functionName: CI_FUNCTION_NAME,
      roleName: CI_FUNCTION_NAME,
      logGroupName: CI_LOG_GROUP_NAME,
      policyName: "Ci",
      statements: [
        // To sign each upload, and to answer what GuardDuty has tagged a release's bundle, by
        // reading the tags of that version. Nothing else of an object: the function reads no
        // bundle, so no address it signs could.
        new PolicyStatement({
          actions: ["s3:GetObjectVersionTagging", "s3:PutObject"],
          resources: [bundles],
          conditions: ownBucket,
        }),
        // To find the version of a bundle to release, by listing the versions of its key. A
        // listing shows an object whatever GuardDuty has tagged it, so a bundle is found as soon
        // as it is uploaded. Held to a listing that asks for keys of a bundle's shape: the
        // function asks with a bundle's whole key as the prefix.
        new PolicyStatement({
          actions: ["s3:ListBucketVersions"],
          resources: [bucket],
          conditions: {
            ...ownBucket,
            StringLike: { "s3:prefix": bundleKey("*", "*") },
          },
        }),
        new PolicyStatement({
          actions: ["sqs:SendMessage"],
          resources: [props.releaseQueue.arn],
        }),
        // To claim each version for its bundle, and to find the bundle a release names. A
        // version is never changed, so only put and get.
        new PolicyStatement({
          actions: ARTEFACT_RECORDER_ACTIONS,
          resources: [props.artefactTable.arn],
        }),
        // To record each release, to record one the queue wouldn't take as refused, to answer
        // how one went, and to find the newest one released, for what a release would do.
        new PolicyStatement({
          actions: RELEASE_RECORDER_ACTIONS,
          resources: [props.releaseTable.arn],
        }),
        // To make the test users a pipeline asks for. Signing one in is Cognito's public API,
        // which takes no grant.
        ...(testUserPools.length === 0
          ? []
          : [
              new PolicyStatement({
                actions: TEST_USER_MAKER_ACTIONS,
                resources: testUserPools,
              }),
            ]),
      ],
      acknowledgements: [
        {
          id: `AwsSolutions-IAM5[Resource::${bundles}]`,
          reason:
            "A bundle's key holds its domain and its hash, which no stack knows. The grant is held to writing keys of that shape and reading their tags, and the function signs one only for the domain a pipeline is allowed for.",
        },
      ],
      code: buildCiFunction({
        issuer: PIPELINE_TOKEN_ISSUER,
        keysUri: PIPELINE_TOKEN_KEYS_URI,
        audience: ciAudience(props.zoneName),
        environments: props.environments,
        domains: props.domains,
        uploads: {
          bucket: props.codeBucketName,
          bucketOwner: stack.account,
          region: stack.region,
          table: props.artefactTable.name,
        },
        releases: {
          queueUrl: props.releaseQueue.url,
          table: props.releaseTable.name,
        },
      }),
      timeout: Duration.seconds(10),
      memorySize: CI_MEMORY_MB,
      reservedConcurrentExecutions: CI_CONCURRENCY,
    });
    this.function = built.function;
    this.role = built.role;

    this.urlHost = cloudFrontFunctionUrl(this.function);
  }
}
