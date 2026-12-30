import { ORIGIN_REQUEST_LOG_REGION } from "@repo/frontdoor-infra";
import {
  ApiIamCheck,
  BucketHttpsCheck,
  FunctionLogGroupCheck,
  FunctionUrlIamCheck,
  LogGroupCheck,
} from "@repo/infra-constructs";
import type { App } from "aws-cdk-lib";
import { Aspects, Validations } from "aws-cdk-lib";
import { AwsSolutionsChecks } from "cdk-nag";

import type { StageConfig } from "./config/types.ts";
import type { Target } from "./config/utils/select-target.ts";
import { trustedIssuers } from "./config/utils/trusted-issuers.ts";
import { gatewayBundles, gatewaySchedules } from "./gateway-bundle.ts";
import { DomainStack } from "./stacks/domain.ts";
import { DomainAccountStack } from "./stacks/domain-account.ts";
import { FrontdoorStack } from "./stacks/frontdoor.ts";
import { FrontdoorEdgeLogsStack } from "./stacks/frontdoor-edge-logs.ts";
import { FrontdoorCallerTokenKeysStack } from "./stacks/frontdoor-keys.ts";
import { FrontdoorSealingKeysStack } from "./stacks/frontdoor-sealing-keys.ts";
import { GatewayStack } from "./stacks/gateway.ts";
import { NetworkStack } from "./stacks/network.ts";
import { SharedFlowLogsStack } from "./stacks/shared-flow-logs.ts";
import { SharedIdentityStack } from "./stacks/shared-identity.ts";
import { SharedManagementStack } from "./stacks/shared-management.ts";
import { SharedReleaseStack } from "./stacks/shared-release.ts";
import { StackTags } from "./tags.ts";

export function buildApp(app: App, stage: StageConfig, target: Target): void {
  // Everything that applies to the whole app: the synth checks, and the one aspect. Add any other
  // here.
  Validations.of(app).addPlugins(
    new AwsSolutionsChecks(app, { verbose: true }),
    new LogGroupCheck(),
    new FunctionLogGroupCheck(),
    new BucketHttpsCheck(),
    new ApiIamCheck(),
    new FunctionUrlIamCheck(),
  );
  Aspects.of(app).add(new StackTags(stage));

  // Built with the shared account's stacks, so a target of one environment builds none of them.
  const flowLogs = target.shared
    ? new SharedFlowLogsStack(app, stage)
    : undefined;

  if (target.shared) {
    new SharedIdentityStack(app, stage.shared);

    const release = new SharedReleaseStack(app, stage);
    const management = new SharedManagementStack(app, stage.shared);

    management.addStackDependency(
      release,
      "The distribution reads the host of the pipeline API's function URL from SSM, where the release stack writes it.",
    );
  }

  for (const environment of target.environments) {
    const edgeLogs = new FrontdoorEdgeLogsStack(
      app,
      environment,
      ORIGIN_REQUEST_LOG_REGION,
    );
    const callerTokenKeys = new FrontdoorCallerTokenKeysStack(app, environment);
    const sealingKeys = new FrontdoorSealingKeysStack(app, environment);
    const frontdoor = new FrontdoorStack(
      app,
      environment,
      trustedIssuers(environment),
    );

    frontdoor.addStackDependency(
      edgeLogs,
      "The edge's Lambda@Edge role attaches the policy the edge logs stack creates, to write to its log group.",
    );

    frontdoor.addStackDependency(
      callerTokenKeys,
      "The edge signs the caller token with the key key rotation makes, and decrypts it with the signing key.",
    );

    frontdoor.addStackDependency(
      sealingKeys,
      "The distribution reads the host of the JWKS function's URL from SSM, where the sealing keys stack writes it.",
    );

    for (const domainAccount of environment.domainAccounts) {
      const network = new NetworkStack(app, {
        environment,
        domainAccount,
        sharedAccount: stage.shared.account,
      });

      if (flowLogs !== undefined) {
        network.addStackDependency(
          flowLogs,
          "The network's flow log is made only once the bucket it writes to exists and lets its account in.",
        );
      }

      for (const gateway of domainAccount.gateways) {
        const gatewayStack = new GatewayStack(app, {
          environment,
          domainAccount,
          gateway,
          bundles: gatewayBundles(gateway.id),
          schedules: gatewaySchedules(gateway.id),
        });

        gatewayStack.addStackDependency(
          network,
          "The gateway reads its placement's subnets and security group, and the endpoints' IDs, from SSM.",
        );
      }

      const account = new DomainAccountStack(app, {
        environment,
        domainAccount,
      });

      // Disabled domains too: a disabled domain keeps its stack, and only loses its route.
      for (const domain of domainAccount.domains) {
        const domainStack = new DomainStack(app, {
          environment,
          domainAccount,
          domain: domain.name,
          sharedAccount: stage.shared.account,
        });

        domainStack.addStackDependency(
          account,
          "The domain's host reads the account's certificate ARN from SSM, and its stage logs through the account's API Gateway logging setting.",
        );

        domainStack.addStackDependency(
          network,
          "The domain's deploy role reads the network's isolated subnets and domain security group from SSM.",
        );

        frontdoor.addStackDependency(
          domainStack,
          "The edge routes to every domain's host, which must exist before it does.",
        );
      }
    }
  }
}
