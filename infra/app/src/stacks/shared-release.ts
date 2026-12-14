import { CrossRegionParameters } from "@repo/infra-constructs";
import {
  ARTEFACT_TABLE_NAME,
  ArtefactTable,
  CI_FUNCTION_NAME,
  CI_ORIGIN_HOST_PARAMETER,
  CiFunction,
  CROSS_REGION_WRITER_LOG_GROUP_NAME,
  DOMAIN_CODE_SCAN_NAME,
  DomainCodeBucket,
  domainCodeBucketName,
  DomainCodeScan,
  MANAGEMENT_REGION,
  RELEASE_DEAD_LETTER_WORKER_NAME,
  RELEASE_TABLE_NAME,
  RELEASE_WORKER_NAME,
  ReleaseDeadLetterWorker,
  releaseQueueUrl,
  ReleaseTable,
  ReleaseWorker,
  SHARED_REGION,
} from "@repo/shared-infra";
import { Stack } from "aws-cdk-lib";
import type { Construct } from "constructs";

import type { EnvironmentConfig, StageConfig } from "../config/types.ts";
import { domainNames, stageDomains } from "../config/utils/domains.ts";
import {
  bundleReaders,
  releaseTargets,
} from "../config/utils/release-targets.ts";

// Where an environment trusts test users: its Frontdoor, and the stage's test user pool, by the ID
// at the end of its issuer, with the client a test user signs in through.
function ciTesting({ frontdoor, testing }: EnvironmentConfig) {
  if (testing === null) return null;
  const { issuer, clientIds } = testing.userIssuer;
  const [clientId] = clientIds;
  if (clientId === undefined) {
    throw new Error(`The test user pool ${issuer} names no app client`);
  }
  return {
    frontdoor: `https://${frontdoor.zone.name}`,
    userPoolId: new URL(issuer).pathname.slice(1),
    clientId,
  };
}

// One per stage, in the stage's own shared account, so the name holds no stage.
export const SHARED_RELEASE_STACK_NAME = "shared-release";

/**
 * The stage's pipeline API: its function, the URL CloudFront reaches it at, the bucket a domain's
 * uploaded code is kept in, the malware scan of it, the table each version of it is recorded in,
 * and the queue and worker that release it. AWS generates the URL's host here, and the distribution is in us-east-1, so the
 * stack writes the host to a parameter there for the distribution's stack to read.
 *
 * The function is built with the stage's domains and the repository each is released from, and
 * the worker with what each domain's release names, so a change to who may release a domain, or
 * where, is a deploy of this stack.
 */
export class SharedReleaseStack extends Stack {
  constructor(scope: Construct, stage: StageConfig) {
    super(scope, SHARED_RELEASE_STACK_NAME, {
      description:
        "Flex pipeline API, which a domain's pipeline releases through",
      env: { account: stage.shared.account, region: SHARED_REGION },
      terminationProtection: true,
    });

    const codeBucketName = domainCodeBucketName(stage.shared.account);
    // By name, since the table's policy names the roles, and each role is granted the table. The
    // bucket's policy names GuardDuty's role the same way.
    const roleArn = (name: string) =>
      `arn:aws:iam::${stage.shared.account}:role/${name}`;

    const { table } = new ReleaseTable(this, "Releases", {
      recorderRoleArn: roleArn(CI_FUNCTION_NAME),
      workerRoleArns: [
        roleArn(RELEASE_WORKER_NAME),
        roleArn(RELEASE_DEAD_LETTER_WORKER_NAME),
      ],
    });
    // The name each function is built with is a plain string, unlike the table's reference.
    const releaseTable = { name: RELEASE_TABLE_NAME, arn: table.tableArn };
    const artefacts = new ArtefactTable(this, "Artefacts", {
      recorderRoleArn: roleArn(CI_FUNCTION_NAME),
    });

    const worker = new ReleaseWorker(this, "Release", {
      codeBucketName,
      targets: releaseTargets(stage),
      producerRoleArn: roleArn(CI_FUNCTION_NAME),
      releaseTable,
    });
    new ReleaseDeadLetterWorker(this, "DeadLetterWorker", {
      deadLetters: worker.deadLetters,
      releaseTable,
    });
    const ci = new CiFunction(this, "Ci", {
      zoneName: stage.shared.zone.name,
      codeBucketName,
      releaseQueue: {
        url: releaseQueueUrl(stage.shared.account),
        arn: worker.queue.queueArn,
      },
      releaseTable,
      artefactTable: {
        name: ARTEFACT_TABLE_NAME,
        arn: artefacts.table.tableArn,
      },
      // A disabled domain too: its code can be released while nothing is routed to it.
      environments: stage.environments.map((environment) => ({
        name: environment.name,
        publishes: environment.release === "publish",
        domains: domainNames(environment),
        testing: ciTesting(environment),
      })),
      // A domain with no repository yet has no entry, so nothing can release it.
      domains: stageDomains(stage).flatMap(({ name, repository }) =>
        repository === null
          ? []
          : [
              {
                name,
                repositoryId: repository.id,
                ownerId: repository.ownerId,
              },
            ],
      ),
    });
    const code = new DomainCodeBucket(this, "Code", {
      bucketName: codeBucketName,
      writerRoleArn: ci.role.roleArn,
      scannerRoleArn: roleArn(DOMAIN_CODE_SCAN_NAME),
      readers: bundleReaders(stage),
    });
    new DomainCodeScan(this, "CodeScan", {
      bucketName: codeBucketName,
      bucket: code.bucket,
    });

    new CrossRegionParameters(this, "CrossRegion", {
      logGroupName: CROSS_REGION_WRITER_LOG_GROUP_NAME,
      parameters: {
        [MANAGEMENT_REGION]: { [CI_ORIGIN_HOST_PARAMETER]: ci.urlHost },
      },
    });
  }
}
