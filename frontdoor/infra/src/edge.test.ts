import { CONTENT_SECURITY_POLICY } from "@repo/infra-constructs";
import { Match, Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";

import {
  buildEdge,
  edgeIn,
  JWKS_ORIGIN_HOST,
  stackIn,
  ZONE,
} from "../test/helpers.ts";
import { REDACTED_HEADERS } from "./edge.ts";

interface Behaviour {
  PathPattern?: string;
  TargetOriginId: string;
  CachePolicyId: unknown;
  ResponseHeadersPolicyId: unknown;
  [setting: string]: unknown;
}

// The distribution's config, as synthesized.
function distributionConfig(template: Template) {
  const [distribution] = Object.values(
    template.findResources("AWS::CloudFront::Distribution"),
  );
  return (
    distribution?.Properties as {
      DistributionConfig: {
        Origins: { Id: string; OriginAccessControlId?: unknown }[];
        DefaultCacheBehavior: Behaviour;
        CacheBehaviors?: Behaviour[];
        CustomErrorResponses?: unknown;
      };
    }
  ).DistributionConfig;
}

interface Rule {
  Name: string;
  Statement: {
    RateBasedStatement?: {
      Limit: number;
      CustomKeys?: { Header: { Name: string } }[];
    };
  };
}

describe("Edge", () => {
  it("refuses any region but us-east-1", () => {
    // Its functions refuse the region too, so they are built where they belong.
    expect(() => edgeIn(stackIn("eu-west-2"), stackIn("us-east-1"))).toThrow(
      "The edge must be created in us-east-1",
    );
  });

  it("has no unacknowledged cdk-nag finding", () => {
    const { app } = buildEdge(true);

    expect(() => app.synth()).not.toThrow();
  });

  it("answers at its zone's apex, with a certificate for it, behind the web ACL", () => {
    const { edge, stack } = buildEdge();
    const template = Template.fromStack(stack);

    template.hasResourceProperties("AWS::CloudFront::Distribution", {
      DistributionConfig: Match.objectLike({
        Enabled: true,
        HttpVersion: "http2and3",
        PriceClass: "PriceClass_100",
        WebACLId: { "Fn::GetAtt": [Match.stringLikeRegexp("WebAcl"), "Arn"] },
        Aliases: [ZONE.zoneName],
        ViewerCertificate: {
          AcmCertificateArn: { Ref: Match.stringLikeRegexp("Certificate") },
          MinimumProtocolVersion: "TLSv1.2_2025",
          SslSupportMethod: "sni-only",
        },
      }),
    });
    expect(edge.url).toBe(`https://${ZONE.zoneName}`);
  });

  it("validates its certificate in the zone it is given, creating no zone", () => {
    const { stack } = buildEdge();
    const template = Template.fromStack(stack);

    template.resourceCountIs("AWS::Route53::HostedZone", 0);
    template.resourceCountIs("AWS::CertificateManager::Certificate", 1);
    template.hasResourceProperties("AWS::CertificateManager::Certificate", {
      DomainName: ZONE.zoneName,
      ValidationMethod: "DNS",
      DomainValidationOptions: [
        { DomainName: ZONE.zoneName, HostedZoneId: ZONE.hostedZoneId },
      ],
    });
    // ACM checks CAA before it issues.
    const [caa] = Object.keys(
      template.findResources("AWS::Route53::RecordSet", {
        Properties: { Type: "CAA" },
      }),
    );
    template.hasResource("AWS::CertificateManager::Certificate", {
      DependsOn: [caa],
    });
    // Anything more would be a name the certificate doesn't cover.
    const [certificate] = Object.values(
      template.findResources("AWS::CertificateManager::Certificate"),
    );
    expect(
      (certificate?.Properties as { SubjectAlternativeNames?: unknown })
        .SubjectAlternativeNames,
    ).toBeUndefined();
  });

  it("writes an alias for IPv4 and IPv6 and a CAA record at the apex, and nothing else", () => {
    const { stack } = buildEdge();
    const template = Template.fromStack(stack);

    const records = Object.values(
      template.findResources("AWS::Route53::RecordSet"),
    ).map(
      (record) =>
        record.Properties as {
          Type: string;
          Name: string;
          HostedZoneId: string;
        },
    );
    expect(records.map(({ Type }) => Type).sort()).toEqual([
      "A",
      "AAAA",
      "CAA",
    ]);
    for (const record of records) {
      expect(record).toMatchObject({
        Name: `${ZONE.zoneName}.`,
        HostedZoneId: ZONE.hostedZoneId,
      });
    }
    for (const type of ["A", "AAAA"]) {
      template.hasResourceProperties("AWS::Route53::RecordSet", {
        Type: type,
        AliasTarget: {
          DNSName: {
            "Fn::GetAtt": [
              Match.stringLikeRegexp("Distribution"),
              "DomainName",
            ],
          },
          HostedZoneId: Match.anyValue(),
        },
      });
    }
    template.hasResourceProperties("AWS::Route53::RecordSet", {
      Type: "CAA",
      ResourceRecords: ['0 issue "amazon.com"'],
    });
  });

  it("sends every path but the key set's to the default origin, caching nothing", () => {
    const { stack } = buildEdge();
    const template = Template.fromStack(stack);

    template.hasResourceProperties("AWS::CloudFront::Distribution", {
      DistributionConfig: {
        Origins: [
          Match.objectLike({
            Id: "default",
            DomainName: {
              "Fn::GetAtt": [
                Match.stringLikeRegexp("DefaultOrigin"),
                "RegionalDomainName",
              ],
            },
            S3OriginConfig: { OriginAccessIdentity: "" },
          }),
          Match.objectLike({ Id: "jwks" }),
        ],
        DefaultCacheBehavior: Match.objectLike({
          TargetOriginId: "default",
          ViewerProtocolPolicy: "https-only",
          AllowedMethods: [
            "GET",
            "HEAD",
            "OPTIONS",
            "PUT",
            "PATCH",
            "POST",
            "DELETE",
          ],
          // CachingDisabled, which AWS manages.
          CachePolicyId: "4135ea2d-6df8-44a3-9df3-4b5a84be39ad",
          OriginRequestPolicyId: {
            Ref: Match.stringLikeRegexp("OriginRequest"),
          },
        }),
      },
    });
    const config = distributionConfig(template);
    expect(config.Origins[0]?.OriginAccessControlId).toBeUndefined();
    // One other behaviour, for one path with no wildcard.
    expect(
      config.CacheBehaviors?.map(({ PathPattern }) => PathPattern),
    ).toEqual(["/.well-known/jwks.json"]);
    // CloudFront's own, so an error is cached as it always was.
    expect(config.CustomErrorResponses).toBeUndefined();
  });

  it("answers the key set's path from the JWKS function's URL, to GET and HEAD, over HTTPS, signing every request", () => {
    const { stack } = buildEdge();
    const template = Template.fromStack(stack);

    template.hasResourceProperties("AWS::CloudFront::Distribution", {
      DistributionConfig: {
        Origins: Match.arrayWith([
          {
            Id: "jwks",
            DomainName: JWKS_ORIGIN_HOST,
            CustomOriginConfig: {
              OriginProtocolPolicy: "https-only",
              OriginSSLProtocols: ["TLSv1.2"],
            },
            OriginAccessControlId: {
              "Fn::GetAtt": [
                Match.stringLikeRegexp("JwksOriginAccessControl"),
                "Id",
              ],
            },
          },
        ]),
        CacheBehaviors: [
          Match.objectLike({
            PathPattern: "/.well-known/jwks.json",
            TargetOriginId: "jwks",
            ViewerProtocolPolicy: "https-only",
            AllowedMethods: ["GET", "HEAD"],
            Compress: false,
          }),
        ],
      },
    });
    template.resourceCountIs("AWS::CloudFront::OriginAccessControl", 1);
    template.hasResourceProperties("AWS::CloudFront::OriginAccessControl", {
      OriginAccessControlConfig: {
        Name: "frontdoor-sandbox-jwks",
        OriginAccessControlOriginType: "lambda",
        SigningBehavior: "always",
        SigningProtocol: "sigv4",
      },
    });
  });

  it("caches the key set for an hour, by its path alone, and forwards nothing of a request", () => {
    const { stack } = buildEdge();
    const template = Template.fromStack(stack);

    template.resourceCountIs("AWS::CloudFront::CachePolicy", 1);
    template.hasResourceProperties("AWS::CloudFront::CachePolicy", {
      CachePolicyConfig: {
        Name: "frontdoor-sandbox-jwks",
        Comment: "The public key set, by its path alone, for an hour",
        MinTTL: 0,
        DefaultTTL: 3600,
        MaxTTL: 3600,
        ParametersInCacheKeyAndForwardedToOrigin: {
          HeadersConfig: { HeaderBehavior: "none" },
          QueryStringsConfig: { QueryStringBehavior: "none" },
          CookiesConfig: { CookieBehavior: "none" },
          EnableAcceptEncodingGzip: false,
          EnableAcceptEncodingBrotli: false,
        },
      },
    });
    const [behaviour, ...others] =
      distributionConfig(template).CacheBehaviors ?? [];
    expect(others).toEqual([]);
    expect(behaviour?.CachePolicyId).toEqual({
      Ref: expect.stringMatching(/^EdgeJwksCache/) as unknown,
    });
    // The cache policy is all that says what the function sees.
    expect(behaviour?.OriginRequestPolicyId).toBeUndefined();
  });

  // The keys are public, and need no token.
  it("runs neither of the edge's functions for the key set", () => {
    const { stack } = buildEdge();
    const [behaviour] =
      distributionConfig(Template.fromStack(stack)).CacheBehaviors ?? [];

    expect(behaviour?.PathPattern).toBe("/.well-known/jwks.json");
    expect(behaviour?.FunctionAssociations).toBeUndefined();
    expect(behaviour?.LambdaFunctionAssociations).toBeUndefined();
  });

  it("sets the security headers on the key set, and leaves how long it is kept to the function", () => {
    const { stack } = buildEdge();
    const template = Template.fromStack(stack);

    template.hasResourceProperties("AWS::CloudFront::ResponseHeadersPolicy", {
      ResponseHeadersPolicyConfig: {
        Name: "frontdoor-sandbox-jwks-response-headers",
        SecurityHeadersConfig: {
          ContentSecurityPolicy: {
            ContentSecurityPolicy: CONTENT_SECURITY_POLICY,
            Override: true,
          },
          ContentTypeOptions: { Override: true },
          FrameOptions: { FrameOption: "DENY", Override: true },
          ReferrerPolicy: { ReferrerPolicy: "no-referrer", Override: true },
          StrictTransportSecurity: {
            AccessControlMaxAgeSec: 31536000,
            IncludeSubdomains: true,
            Override: true,
          },
        },
        CustomHeadersConfig: {
          Items: [
            {
              Header: "X-Permitted-Cross-Domain-Policies",
              Value: "none",
              Override: true,
            },
            {
              Header: "Cross-Origin-Resource-Policy",
              Value: "same-origin",
              Override: true,
            },
          ],
        },
        RemoveHeadersConfig: { Items: [{ Header: "x-amzn-trace-id" }] },
      },
    });
    const config = distributionConfig(template);
    const [behaviour] = config.CacheBehaviors ?? [];
    expect(behaviour?.ResponseHeadersPolicyId).toEqual({
      Ref: expect.stringMatching(/^EdgeJwksResponseHeaders/) as unknown,
    });
    expect(config.DefaultCacheBehavior.ResponseHeadersPolicyId).toEqual({
      Ref: expect.stringMatching(/^EdgeResponseHeaders/) as unknown,
    });
  });

  it("lets the JWKS invalidation function's role, by its name, invalidate on this distribution alone", () => {
    const { stack, edge } = buildEdge();
    const template = Template.fromStack(stack);
    const [distributionId] = Object.keys(
      template.findResources("AWS::CloudFront::Distribution"),
    );

    template.resourceCountIs("AWS::IAM::Policy", 1);
    template.hasResourceProperties("AWS::IAM::Policy", {
      PolicyName: "frontdoor-sandbox-jwks-invalidation",
      Roles: ["frontdoor-sandbox-jwks-invalidation"],
      PolicyDocument: {
        Statement: [
          {
            Effect: "Allow",
            Action: "cloudfront:CreateInvalidation",
            Resource: {
              "Fn::Join": [
                "",
                [
                  "arn:aws:cloudfront::123456789012:distribution/",
                  { Ref: distributionId },
                ],
              ],
            },
          },
        ],
        Version: "2012-10-17",
      },
    });
    expect(stack.resolve(edge.jwksInvalidationPolicy.policyName)).toBe(
      "frontdoor-sandbox-jwks-invalidation",
    );
  });

  it("forwards eight headers and every query string to the origin, and no cookies", () => {
    const { stack } = buildEdge();
    const template = Template.fromStack(stack);

    template.resourceCountIs("AWS::CloudFront::OriginRequestPolicy", 1);
    template.hasResourceProperties("AWS::CloudFront::OriginRequestPolicy", {
      OriginRequestPolicyConfig: {
        Name: "frontdoor-sandbox-forwarded-headers",
        HeadersConfig: {
          HeaderBehavior: "whitelist",
          Headers: [
            "authorization",
            "content-type",
            "accept",
            "x-correlation-id",
            "x-flex-mock-gateways",
            "x-flex-secure",
            "x-flex-sealed",
            "x-flex-unsealed",
          ],
        },
        QueryStringsConfig: { QueryStringBehavior: "all" },
        CookiesConfig: { CookieBehavior: "none" },
      },
    });
  });

  it("keeps an empty, private default origin, which nothing signs requests to", () => {
    const { stack } = buildEdge();
    const template = Template.fromStack(stack);

    template.resourceCountIs("AWS::S3::Bucket", 1);
    template.hasResource("AWS::S3::Bucket", {
      DeletionPolicy: "Delete",
      Properties: Match.objectLike({
        PublicAccessBlockConfiguration: {
          BlockPublicAcls: true,
          BlockPublicPolicy: true,
          IgnorePublicAcls: true,
          RestrictPublicBuckets: true,
        },
        BucketEncryption: {
          ServerSideEncryptionConfiguration: [
            { ServerSideEncryptionByDefault: { SSEAlgorithm: "AES256" } },
          ],
        },
      }),
    });
    // The one origin access control is the JWKS function's.
    expect(
      distributionConfig(template)
        .Origins.filter(
          ({ OriginAccessControlId }) => OriginAccessControlId !== undefined,
        )
        .map(({ Id }) => Id),
    ).toEqual(["jwks"]);
    template.resourceCountIs(
      "AWS::CloudFront::CloudFrontOriginAccessIdentity",
      0,
    );
    // The bucket policy holds the platform's HTTPS and TLS denials, and grants nothing.
    const [policy] = Object.values(
      template.findResources("AWS::S3::BucketPolicy"),
    );
    const statements = (
      policy?.Properties as {
        PolicyDocument: { Statement: { Effect: string }[] };
      }
    ).PolicyDocument.Statement;
    expect(statements.map((statement) => statement.Effect)).toEqual([
      "Deny",
      "Deny",
    ]);
  });

  it("runs the given CloudFront Function on every viewer request", () => {
    const { stack } = buildEdge();
    const template = Template.fromStack(stack);

    template.hasResourceProperties("AWS::CloudFront::Distribution", {
      DistributionConfig: {
        DefaultCacheBehavior: Match.objectLike({
          FunctionAssociations: [
            {
              EventType: "viewer-request",
              FunctionARN: {
                "Fn::GetAtt": [
                  Match.stringLikeRegexp("ViewerRequest"),
                  "FunctionARN",
                ],
              },
            },
          ],
        }),
      },
    });
  });

  it("runs the given Lambda@Edge version at origin request, with the body", () => {
    const { stack } = buildEdge();
    const template = Template.fromStack(stack);

    template.hasResourceProperties("AWS::CloudFront::Distribution", {
      DistributionConfig: {
        DefaultCacheBehavior: Match.objectLike({
          LambdaFunctionAssociations: [
            {
              EventType: "origin-request",
              IncludeBody: true,
              LambdaFunctionARN: {
                Ref: Match.stringLikeRegexp(
                  "OriginRequestFunctionCurrentVersion",
                ),
              },
            },
          ],
        }),
      },
    });
  });

  it("sets the security headers on every response, keeps it out of caches, and strips API Gateway's", () => {
    const { stack } = buildEdge();
    const template = Template.fromStack(stack);

    template.hasResourceProperties("AWS::CloudFront::ResponseHeadersPolicy", {
      ResponseHeadersPolicyConfig: {
        Name: "frontdoor-sandbox-response-headers",
        SecurityHeadersConfig: {
          ContentSecurityPolicy: {
            ContentSecurityPolicy: CONTENT_SECURITY_POLICY,
            Override: true,
          },
          ContentTypeOptions: { Override: true },
          FrameOptions: { FrameOption: "DENY", Override: true },
          ReferrerPolicy: { ReferrerPolicy: "no-referrer", Override: true },
          StrictTransportSecurity: {
            AccessControlMaxAgeSec: 31536000,
            IncludeSubdomains: true,
            Override: true,
          },
        },
        CustomHeadersConfig: {
          Items: [
            {
              Header: "X-Permitted-Cross-Domain-Policies",
              Value: "none",
              Override: true,
            },
            { Header: "Cache-Control", Value: "no-store", Override: true },
            {
              Header: "Cross-Origin-Resource-Policy",
              Value: "same-origin",
              Override: true,
            },
          ],
        },
        RemoveHeadersConfig: {
          Items: [
            { Header: "x-amz-apigw-id" },
            { Header: "x-amzn-trace-id" },
            { Header: "x-amzn-remapped-authorization" },
            { Header: "x-amzn-remapped-connection" },
            { Header: "x-amzn-remapped-content-md5" },
            { Header: "x-amzn-remapped-date" },
            { Header: "x-amzn-remapped-max-forwards" },
            { Header: "x-amzn-remapped-server" },
            { Header: "x-amzn-remapped-user-agent" },
            { Header: "x-amzn-remapped-www-authenticate" },
          ],
        },
      },
    });
  });

  it("limits each token to 1,000 requests and each address to 5,000 in five minutes", () => {
    const { stack } = buildEdge();
    const template = Template.fromStack(stack);
    const [webAcl] = Object.values(
      template.findResources("AWS::WAFv2::WebACL"),
    );
    const { Name, Rules } = webAcl?.Properties as {
      Name: string;
      Rules: Rule[];
    };
    const rate = (name: string) =>
      Rules.find((rule) => rule.Name === name)?.Statement.RateBasedStatement;

    expect(Name).toBe("frontdoor-sandbox-web-acl");
    expect(rate("RateLimitPerToken")).toMatchObject({
      Limit: 1000,
      CustomKeys: [{ Header: { Name: "authorization" } }],
    });
    expect(rate("RateLimitPerIp")).toMatchObject({ Limit: 5000 });
  });

  // A token in a log is a token anyone who reads the log can use until it expires.
  it("keeps credentials and sealed values out of the web ACL's logs and samples", () => {
    const { stack } = buildEdge();
    const template = Template.fromStack(stack);

    // A sealed value as the app sends it, and an unsealed one, which only a caller forging the
    // edge's own header would send.
    expect(REDACTED_HEADERS).toEqual([
      "authorization",
      "cookie",
      "x-flex-sealed",
      "x-flex-unsealed",
    ]);
    template.hasResourceProperties("AWS::Logs::LogGroup", {
      LogGroupName: "aws-waf-logs-frontdoor-sandbox-web-acl",
    });
    template.hasResourceProperties("AWS::WAFv2::LoggingConfiguration", {
      RedactedFields: REDACTED_HEADERS.map((Name) => ({
        SingleHeader: { Name },
      })),
    });
    template.hasResourceProperties("AWS::WAFv2::WebACL", {
      DataProtectionConfig: {
        DataProtections: REDACTED_HEADERS.map((header) =>
          Match.objectLike({
            Action: "SUBSTITUTION",
            Field: { FieldType: "SINGLE_HEADER", FieldKeys: [header] },
          }),
        ),
      },
    });
  });

  it("delivers access logs to a retained log group through standard logging v2", () => {
    const { edge, stack } = buildEdge();
    const template = Template.fromStack(stack);

    template.hasResourceProperties("AWS::CloudFront::Distribution", {
      DistributionConfig: Match.not(
        Match.objectLike({ Logging: Match.anyValue() }),
      ),
    });
    template.hasResource("AWS::Logs::LogGroup", {
      DeletionPolicy: "Retain",
      Properties: Match.not(
        Match.objectLike({ LogGroupName: Match.anyValue() }),
      ),
    });
    template.hasResourceProperties("AWS::Logs::DeliverySource", {
      Name: "frontdoor-sandbox-access-logs",
      LogType: "ACCESS_LOGS",
      ResourceArn: {
        "Fn::Join": [
          "",
          Match.arrayWith([
            Match.stringLikeRegexp(":cloudfront::"),
            { Ref: Match.stringLikeRegexp("Distribution") },
          ]),
        ],
      },
    });
    template.hasResourceProperties("AWS::Logs::DeliveryDestination", {
      Name: "frontdoor-sandbox-access-logs",
      DeliveryDestinationType: "CWL",
      DestinationResourceArn: {
        "Fn::GetAtt": [Match.stringLikeRegexp("AccessLogs"), "Arn"],
      },
    });
    template.hasResourceProperties("AWS::Logs::Delivery", {
      DeliverySourceName: "frontdoor-sandbox-access-logs",
      DeliveryDestinationArn: {
        "Fn::GetAtt": [Match.stringLikeRegexp("AccessLogDestination"), "Arn"],
      },
    });
    template.hasResourceProperties("AWS::Logs::ResourcePolicy", {
      PolicyName: "frontdoor-sandbox-access-logs",
    });
    const [policy] = Object.values(
      template.findResources("AWS::Logs::ResourcePolicy", {
        Properties: { PolicyName: "frontdoor-sandbox-access-logs" },
      }),
    );
    const document = JSON.stringify(
      (policy?.Properties as { PolicyDocument: unknown }).PolicyDocument,
    );
    expect(document).toContain("delivery.logs.amazonaws.com");
    expect(document).toContain("logs:PutLogEvents");
    expect(document).toContain("aws:SourceAccount");
    expect(document).toContain("delivery-source/frontdoor-sandbox-access-logs");
    expect(edge.accessLogGroup.logGroupName).toBeTruthy();
  });
});
