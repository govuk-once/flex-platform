// The Lambda@Edge origin request event, the request a function returns to forward it, and the
// response a function can generate in its place.

import type { TrustedIssuer } from "@repo/frontdoor-shared";

// Keyed by the lowercase header name. Each value of a repeated header is its own entry, and `key`
// holds the name as the caller wrote it.
export type CloudFrontHeaders = Record<
  string,
  { key?: string; value: string }[] | undefined
>;

// The body, which the association includes. A request without one, such as a GET, still has the
// field, with empty `data` (the SigV4 probe, 15 October 2026). CloudFront always gives it base64-encoded, and
// truncates one over 1 MB. With `action` left as `read-only`, CloudFront forwards the body it
// received, which is what the signature's hash is over.
export interface CloudFrontRequestBody {
  action: "read-only" | "replace";
  data: string;
  encoding: "base64" | "text";
  inputTruncated: boolean;
}

// Where CloudFront sends the request: exactly one of a custom or an S3 origin. It arrives as the
// distribution's S3 default origin, which the function never reads, and a forwarded request
// leaves as the domain's custom origin.
export type CloudFrontOrigin =
  { custom: CloudFrontCustomOrigin } | { s3: Record<string, unknown> };

export interface CloudFrontCustomOrigin {
  customHeaders: CloudFrontHeaders;
  domainName: string;
  keepaliveTimeout: number;
  path: string;
  port: number;
  protocol: "https";
  readTimeout: number;
  sslProtocols: string[];
}

export interface CloudFrontRequest {
  body: CloudFrontRequestBody;
  clientIp: string;
  headers: CloudFrontHeaders;
  method: string;
  origin: CloudFrontOrigin;
  querystring: string;
  uri: string;
}

// CloudFront sends one record, as every example in its documentation shows.
export interface OriginRequestEvent {
  Records: [
    {
      cf: {
        config: {
          distributionDomainName: string;
          distributionId: string;
          eventType: string;
          requestId: string;
        };
        request: CloudFrontRequest;
      };
    },
  ];
}

export interface CloudFrontResultResponse {
  status: string;
  statusDescription: string;
  headers: CloudFrontHeaders;
  body: string;
  bodyEncoding: "text";
}

// Baked into the function when it is built, once per environment.
export interface OriginRequestConfig {
  readonly issuers: readonly TrustedIssuer[];
  /** Each domain's API host, by domain name. A domain with no entry is a 404. */
  readonly routes: Readonly<Record<string, string>>;
  /** The caller token's audience, which the environment's gateways check. */
  readonly callerTokenAudience: string;
  /** The table the edge reads the keys it signs with from, in the signing region. */
  readonly privateKeysTable: string;
  /** The table the edge reads the keys it unseals with from, in the signing region. */
  readonly sealingPrivateKeysTable: string;
  /** The secret the edge derives each caller's push ID with, by name, in the signing region. */
  readonly pushIdSecret: string;
  /** Who may choose mock gateways, and which, or `null` where the environment has none. */
  readonly mockGateways: MockGatewaysConfig | null;
}

/** Where an environment has mock gateways, which its test users may choose. */
export interface MockGatewaysConfig {
  /** The test user pool's issuer, one of `issuers`. Only its users may choose. */
  readonly issuer: string;
  /** Every gateway in the environment, by id. Each has a mock. */
  readonly gatewayIds: readonly string[];
}
