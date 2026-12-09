import { CALLER_TOKEN_HEADER } from "@repo/frontdoor-origin-request";
import { MOCK_GATEWAYS_HEADER } from "@repo/frontdoor-shared";
import {
  SEALED_HEADER,
  UNSEALED_HEADER,
} from "@repo/frontdoor-shared/sealed-value";
import {
  CfnOriginRequestPolicy,
  type IOriginRequestPolicy,
  OriginRequestPolicy,
} from "aws-cdk-lib/aws-cloudfront";
import { Construct } from "constructs";

import { originRequestPolicyName } from "./names.ts";

/**
 * The only viewer headers the origin sees, and so the only ones Lambda@Edge's origin request event
 * holds. No cookies, and none of CloudFront's viewer IP and location headers.
 *
 * A test user's choice of mock gateways is here so that Lambda@Edge sees it, in every environment,
 * as config alone decides where it is allowed. The CloudFront Function refuses it where it isn't,
 * and Lambda@Edge never forwards it to a domain.
 *
 * It also names every header Lambda@Edge sets, but for `host` and AWS's `x-amz-*` signing
 * headers: CloudFront forwards a header a function adds only some of the time unless the policy
 * names it. The caller token's header and the unsealed value's are here for that reason alone; the
 * CloudFront Function removes a caller's copy of each.
 *
 * A sealed value's header is the one `x-flex-` header a caller sends. Lambda@Edge reads it, and
 * removes it from every request it forwards.
 */
export const FORWARDED_HEADERS = [
  "authorization",
  "content-type",
  "accept",
  "x-correlation-id",
  MOCK_GATEWAYS_HEADER,
  CALLER_TOKEN_HEADER,
  SEALED_HEADER,
  UNSEALED_HEADER,
] as const;

/**
 * Forwards `FORWARDED_HEADERS` and every query string. It's built at the CloudFormation level
 * because CDK's header allowlist refuses `authorization`, which CloudFront accepts
 * (aws-cdk#28883). Caching stays off in the cache policy, which this doesn't touch.
 */
export interface EdgeOriginRequestPolicyProps {
  readonly environment: string;
}

export class EdgeOriginRequestPolicy extends Construct {
  public readonly policy: IOriginRequestPolicy;

  constructor(
    scope: Construct,
    id: string,
    props: EdgeOriginRequestPolicyProps,
  ) {
    super(scope, id);

    const policy = new CfnOriginRequestPolicy(this, "Resource", {
      originRequestPolicyConfig: {
        name: originRequestPolicyName(props.environment),
        headersConfig: {
          headerBehavior: "whitelist",
          headers: [...FORWARDED_HEADERS],
        },
        queryStringsConfig: { queryStringBehavior: "all" },
        cookiesConfig: { cookieBehavior: "none" },
      },
    });
    this.policy = OriginRequestPolicy.fromOriginRequestPolicyId(
      this,
      "Policy",
      policy.ref,
    );
  }
}
