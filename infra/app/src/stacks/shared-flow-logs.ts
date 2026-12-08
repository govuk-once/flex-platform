import {
  FlowLogBucket,
  flowLogBucketName,
  SHARED_REGION,
} from "@repo/shared-infra";
import { sortedNames } from "@repo/utils/sorted-names";
import { Stack } from "aws-cdk-lib";
import type { Construct } from "constructs";

import type { StageConfig } from "../config/types.ts";

// One per stage, in the stage's own shared account, so the name holds no stage.
export const SHARED_FLOW_LOGS_STACK_NAME = "shared-flow-logs";

/**
 * The bucket every network of the stage writes its flow logs to. A stack of its own: the bucket
 * is locked, and shares nothing with what the shared account's other stacks hold. Each network's
 * stack deploys after it, since a flow log is made only once its bucket lets it write.
 */
export class SharedFlowLogsStack extends Stack {
  constructor(scope: Construct, stage: StageConfig) {
    super(scope, SHARED_FLOW_LOGS_STACK_NAME, {
      description: "Flex flow logs, from every network of the stage",
      env: { account: stage.shared.account, region: SHARED_REGION },
      // Deleting it would leave the bucket, which is retained and locked, out of the app's hands,
      // with every network still writing to it.
      terminationProtection: true,
    });

    new FlowLogBucket(this, "FlowLogs", {
      bucketName: flowLogBucketName(stage.shared.account),
      // Every domain account of the stage, whichever environments are being built.
      sourceAccounts: sortedNames(
        new Set(
          stage.environments.flatMap(({ domainAccounts }) =>
            domainAccounts.map(({ account }) => account),
          ),
        ),
      ),
    });
  }
}
