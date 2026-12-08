import { cdkApp } from "@repo/infra-constructs";
import { flowLogBucketName, SHARED_REGION } from "@repo/shared-infra";
import { Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";

import { FIXTURE_STAGES, synthesizedStage } from "../../test/helpers.ts";
import { buildApp } from "../build-app.ts";
import { selectTarget } from "../config/utils/select-target.ts";
import { inventory } from "../inventory.ts";
import { networkStackName } from "./network.ts";
import {
  SHARED_FLOW_LOGS_STACK_NAME,
  SharedFlowLogsStack,
} from "./shared-flow-logs.ts";

const [, , PROD] = FIXTURE_STAGES;

const DOMAIN_ACCOUNTS = PROD.environments.flatMap(({ domainAccounts }) =>
  domainAccounts.map(({ account }) => account),
);

describe("SharedFlowLogsStack", () => {
  it.each(FIXTURE_STAGES)("is built in $name", (stage) => {
    expect(
      synthesizedStage(stage).stacks.map((stack) => stack.stackName),
    ).toContain(SHARED_FLOW_LOGS_STACK_NAME);
  });

  it("is in the stage's shared account, in its region, protected from deletion", () => {
    const stack = new SharedFlowLogsStack(cdkApp(), PROD);

    expect(stack.stackName).toBe("shared-flow-logs");
    expect(stack.account).toBe(PROD.shared.account);
    expect(stack.region).toBe(SHARED_REGION);
    expect(stack.terminationProtection).toBe(true);
  });

  it("holds one bucket, named for the shared account", () => {
    const template = Template.fromStack(
      new SharedFlowLogsStack(cdkApp(), PROD),
    );

    template.resourceCountIs("AWS::S3::Bucket", 1);
    template.hasResourceProperties("AWS::S3::Bucket", {
      BucketName: flowLogBucketName(PROD.shared.account),
    });
  });

  // Each network's flow log names the bucket the same way, so its account must be let in.
  it("lets every domain account of the stage write its flow logs, and no other account", () => {
    const template = Template.fromStack(
      new SharedFlowLogsStack(cdkApp(), PROD),
    );
    const [policy] = Object.values(
      template.findResources("AWS::S3::BucketPolicy"),
    ) as {
      Properties: {
        PolicyDocument: {
          Statement: { Sid?: string; Condition?: Record<string, unknown> }[];
        };
      };
    }[];

    const writers = policy?.Properties.PolicyDocument.Statement.flatMap(
      ({ Sid }) =>
        Sid?.startsWith("DeliverFlowLogs") === true
          ? [Sid.slice("DeliverFlowLogs".length)]
          : [],
    );
    expect(writers?.toSorted()).toEqual(DOMAIN_ACCOUNTS.toSorted());
    expect(DOMAIN_ACCOUNTS.length).toBeGreaterThan(1);
  });

  it("writes each network's flow logs to the bucket, by the name the stack gives it", () => {
    const assembly = synthesizedStage(PROD);

    for (const environment of PROD.environments) {
      for (const domainAccount of environment.domainAccounts) {
        const template = Template.fromJSON(
          assembly.getStackByName(networkStackName(environment, domainAccount))
            .template as Record<string, unknown>,
        );
        template.hasResourceProperties("AWS::EC2::FlowLog", {
          LogDestinationType: "s3",
          LogDestination: `arn:aws:s3:::${flowLogBucketName(PROD.shared.account)}`,
        });
      }
    }
  });

  // A flow log is made only once its bucket lets it write, so the bucket deploys first.
  it("deploys before every network of the stage, and waits for nothing", () => {
    const stacks = inventory(synthesizedStage(PROD));
    const networks = PROD.environments.flatMap((environment) =>
      environment.domainAccounts.map((domainAccount) =>
        networkStackName(environment, domainAccount),
      ),
    );

    for (const stack of stacks) {
      if (stack.name === SHARED_FLOW_LOGS_STACK_NAME) {
        expect(stack.dependencies).toEqual([]);
      }
      if (networks.includes(stack.name)) {
        expect(stack.dependencies).toContain(SHARED_FLOW_LOGS_STACK_NAME);
      }
    }
    expect(networks.length).toBeGreaterThan(0);
  });

  // A target of one environment builds none of the shared account's stacks.
  it("is left out when one environment alone is built, with its network still built", () => {
    const [environment] = PROD.environments;
    const app = cdkApp();
    buildApp(app, PROD, selectTarget(PROD, environment.name));
    const names = app.synth().stacks.map((stack) => stack.stackName);

    expect(names).not.toContain(SHARED_FLOW_LOGS_STACK_NAME);
    expect(names).toContain(
      networkStackName(environment, environment.domainAccounts[0]),
    );
  });
});
