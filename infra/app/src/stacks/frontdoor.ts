import { domainHost } from "@repo/domain-infra";
import {
  Edge,
  OriginRequestFunction,
  viewerRequestFunctionName,
} from "@repo/frontdoor-infra";
import type { MockGatewaysConfig } from "@repo/frontdoor-origin-request";
import type { TrustedIssuer } from "@repo/frontdoor-shared";
import { buildViewerRequestFunction } from "@repo/frontdoor-viewer-request/build";
import { PlatformCloudFrontFunction } from "@repo/infra-constructs";
import { sortedEntries } from "@repo/utils/sorted-entries";
import { sortedNames } from "@repo/utils/sorted-names";
import { CfnOutput, Stack } from "aws-cdk-lib";
import type { Construct } from "constructs";

import type { EnvironmentConfig } from "../config/types.ts";

/** Where CloudFront takes a web ACL from. */
export const FRONTDOOR_REGION = "us-east-1";

// The environment's main stack, so the one name with no thing (see frontdoor/infra's names.ts).
export function frontdoorStackName(environment: EnvironmentConfig): string {
  return `frontdoor-${environment.name}`;
}

/**
 * One environment's edge, in its frontdoor account, trusting the issuers `trustedIssuers` builds. Nothing it creates is exposed: another stack
 * that reached in would take a dependency on this one.
 */
export class FrontdoorStack extends Stack {
  constructor(
    scope: Construct,
    environment: EnvironmentConfig,
    issuers: readonly TrustedIssuer[],
  ) {
    super(scope, frontdoorStackName(environment), {
      description: `Flex front door for the ${environment.name} environment`,
      env: { account: environment.frontdoor.account, region: FRONTDOOR_REGION },
      // Deleting it takes the app's entry point and its name with it, so it takes a deliberate
      // step first, whatever asks.
      terminationProtection: true,
    });

    // Checks each request's structure, with the environment's issuers baked in.
    const viewerRequest = new PlatformCloudFrontFunction(
      this,
      "ViewerRequest",
      {
        functionName: viewerRequestFunctionName(environment.name),
        code: buildViewerRequestFunction({
          issuers,
          mockGateways: environment.testing?.mockGateways === true,
        }),
      },
    );

    const originRequest = new OriginRequestFunction(this, "OriginRequest", {
      environment: environment.name,
      issuers,
      routes: domainRoutes(environment),
      apiAccounts: environment.domainAccounts.map(({ account }) => account),
      mockGateways: mockGateways(environment),
    });

    const edge = new Edge(this, "Edge", {
      environment: environment.name,
      zone: {
        zoneName: environment.frontdoor.zone.name,
        hostedZoneId: environment.frontdoor.zone.id,
      },
      viewerRequestFunction: viewerRequest.function,
      originRequestFunction: originRequest.version,
    });

    // The one value nothing can derive: CloudFront names the distribution.
    new CfnOutput(this, "DistributionDomainName", {
      value: edge.distribution.distributionDomainName,
    });
  }
}

// Each enabled domain's host, by domain name. A disabled domain has no route, so the edge answers a request for it as it answers an unknown domain. Sorted, so the bundle the routes are baked into
// is the same whatever order config lists them in.
export function domainRoutes(
  environment: EnvironmentConfig,
): Record<string, string> {
  const hosts = Object.fromEntries(
    environment.domainAccounts.flatMap(({ domains, zone }) =>
      domains
        .filter(({ disabled }) => disabled !== true)
        .map(({ name }) => [name, domainHost(name, zone.name)] as const),
    ),
  );

  return Object.fromEntries(sortedEntries(hosts));
}

// Where the environment has mock gateways, its test users may choose any of its gateways' mocks.
// Every domain account runs its own copy of a gateway, so an id is listed once, sorted, so the
// bundle it is baked into is the same whatever order config lists them in.
export function mockGateways(
  environment: EnvironmentConfig,
): MockGatewaysConfig | null {
  const { testing } = environment;
  if (testing?.mockGateways !== true) return null;
  const gatewayIds = new Set(
    environment.domainAccounts.flatMap(({ gateways }) =>
      gateways.map(({ id }) => id),
    ),
  );
  return {
    issuer: testing.userIssuer.issuer,
    gatewayIds: sortedNames(gatewayIds),
  };
}
