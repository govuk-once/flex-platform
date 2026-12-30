import { crossRegionParameterName } from "@repo/infra-constructs";

// Names derived from config. The app and the edge build them with these same functions, so a
// consumer that needs one never reads it back from the deployed stack.
//
// Every name follows one template, and stack names too:
//
//   frontdoor-{environment}-{thing}            such as frontdoor-production-origin-request
//   frontdoor-{environment}-{thing}-{region}   for one of a set, one per region
//   frontdoor-{environment}                    the environment's main stack alone
//
// A log group's name is a path instead: /flex/frontdoor/{environment}/{thing}. Where AWS requires
// a prefix, the name above follows it: WAF's aws-waf-logs-, and CloudFront's
// /aws/cloudfront/function/ before the function's name. The constructs in @repo/infra-constructs
// that create those two log groups derive their names.

export function webAclName(environment: string): string {
  return `frontdoor-${environment}-web-acl`;
}

/** The CloudFront Function's name, which also names the log group CloudFront writes it to. */
export function viewerRequestFunctionName(environment: string): string {
  return `frontdoor-${environment}-viewer-request`;
}

/**
 * The access log delivery's names: its source, its destination and the account's resource policy
 * that lets it write. CloudFormation names the log group the logs are delivered to.
 */
export function accessLogsName(environment: string): string {
  return `frontdoor-${environment}-access-logs`;
}

/** The origin request policy, which names the viewer headers the origin sees. */
export function originRequestPolicyName(environment: string): string {
  return `frontdoor-${environment}-forwarded-headers`;
}

/** The response headers policy, which sets the security headers on every response. */
export function responseHeadersPolicyName(environment: string): string {
  return `frontdoor-${environment}-response-headers`;
}

/** The Lambda@Edge function's name. */
export function originRequestFunctionName(environment: string): string {
  return `frontdoor-${environment}-origin-request`;
}

/** The Lambda@Edge function's role. Domain APIs name it to let the edge call them. */
export function edgeRoleName(environment: string): string {
  return `frontdoor-${environment}-edge`;
}

/**
 * Lambda@Edge writes a function's logs in the region each copy ran in, to this name in every
 * region. Only `ORIGIN_REQUEST_LOG_REGION`'s group exists, and only it accepts the role's writes.
 */
export function originRequestLogGroupName(environment: string): string {
  return `/flex/frontdoor/${environment}/origin-request`;
}

/** The policy that lets the function's role write to its log group in one region. */
export function originRequestLogsPolicyName(
  environment: string,
  region: string,
): string {
  return `frontdoor-${environment}-origin-request-logs-${region}`;
}

/** The one region whose copy of the origin request function's log group exists. */
export const ORIGIN_REQUEST_LOG_REGION = "eu-west-2";

/** A kind of key's rotation role, in the frontdoor account. */
export function keyRotationRoleName(environment: string, kind: string): string {
  return `frontdoor-${environment}-${kind}-key-rotation`;
}

/**
 * The alias of the KMS key that wraps a kind of key's private keys, such as the caller token's
 * signing keys.
 */
export function wrappingKeyAliasName(
  environment: string,
  kind: string,
): string {
  return `alias/frontdoor-${environment}-${kind}`;
}

/**
 * The secret the edge derives each caller's push ID with. Secrets Manager adds six characters of
 * its own to the ARN, so a policy names it by a pattern.
 */
export function pushIdSecretName(environment: string): string {
  return `frontdoor-${environment}-push-id-secret`;
}

/**
 * A kind of key's private keys, such as the caller token's, which its readers read. Key rotation
 * writes them; no stack does.
 */
export function privateKeysTableName(
  environment: string,
  kind: string,
): string {
  return `frontdoor-${environment}-${kind}-private-keys`;
}

/**
 * A kind of key's public keys, and key rotation's own record of them, which its readers read. Key
 * rotation writes them; no stack does.
 */
export function publicKeysTableName(environment: string, kind: string): string {
  return `frontdoor-${environment}-${kind}-public-keys`;
}

/** A kind of key's rotation function, and the schedule that runs it. */
export function keyRotationFunctionName(
  environment: string,
  kind: string,
): string {
  return `frontdoor-${environment}-${kind}-key-rotation`;
}

/** The role EventBridge Scheduler runs a kind of key's rotation as, in the frontdoor account. */
export function keyRotationScheduleRoleName(
  environment: string,
  kind: string,
): string {
  return `frontdoor-${environment}-${kind}-key-rotation-schedule`;
}

/** The alarm on a kind of key's failed rotation runs. */
export function keyRotationAlarmName(
  environment: string,
  kind: string,
): string {
  return `frontdoor-${environment}-${kind}-key-rotation-failed`;
}

/** The alarm on a kind of key's rotation not running. */
export function keyRotationMissedAlarmName(
  environment: string,
  kind: string,
): string {
  return `frontdoor-${environment}-${kind}-key-rotation-missed`;
}

/** A kind of key's rotation log group. */
export function keyRotationLogGroupName(
  environment: string,
  kind: string,
): string {
  return `/flex/frontdoor/${environment}/${kind}-key-rotation`;
}

/** The function that publishes the sealing keys' public keys as a JWK set. */
export function jwksFunctionName(environment: string): string {
  return `frontdoor-${environment}-jwks`;
}

/** The JWKS function's role, which the sealing public keys' table names as its one reader. */
export function jwksRoleName(environment: string): string {
  return `frontdoor-${environment}-jwks`;
}

export function jwksLogGroupName(environment: string): string {
  return `/flex/frontdoor/${environment}/jwks`;
}

/** The cache policy the key set is cached by. */
export function jwksCachePolicyName(environment: string): string {
  return `frontdoor-${environment}-jwks`;
}

/** The response headers policy for the key set, which leaves `Cache-Control` to the function. */
export function jwksResponseHeadersPolicyName(environment: string): string {
  return `frontdoor-${environment}-jwks-response-headers`;
}

/** The origin access control CloudFront signs requests to the JWKS function with. */
export function jwksOriginAccessControlName(environment: string): string {
  return `frontdoor-${environment}-jwks`;
}

/**
 * Where the distribution's stack reads the host of the JWKS function's URL, which AWS generates
 * in the function's region. It holds no environment: a frontdoor account is one environment's.
 */
export const JWKS_ORIGIN_HOST_PARAMETER = crossRegionParameterName(
  "frontdoor",
  "jwks-origin-host",
);

/** The log group of the function that writes the parameter above. */
export function jwksOriginHostWriterLogGroupName(environment: string): string {
  return `/flex/frontdoor/${environment}/jwks-origin-host-writer`;
}

/** The function that has CloudFront drop its copies of the key set when the sealing keys change. */
export function jwksInvalidationFunctionName(environment: string): string {
  return `frontdoor-${environment}-jwks-invalidation`;
}

/** The JWKS invalidation function's role, which the distribution's stack lets invalidate. */
export function jwksInvalidationRoleName(environment: string): string {
  return `frontdoor-${environment}-jwks-invalidation`;
}

export function jwksInvalidationLogGroupName(environment: string): string {
  return `/flex/frontdoor/${environment}/jwks-invalidation`;
}

/** The alarm on the JWKS invalidation function's failures. */
export function jwksInvalidationAlarmName(environment: string): string {
  return `frontdoor-${environment}-jwks-invalidation-failed`;
}

/**
 * The policy the distribution's stack attaches to the JWKS invalidation function's role, which
 * names the distribution.
 */
export function jwksInvalidationPolicyName(environment: string): string {
  return `frontdoor-${environment}-jwks-invalidation`;
}

/**
 * Where the JWKS invalidation function reads the distribution's ID, which AWS generates, in the
 * function's region. It holds no environment: a frontdoor account is one environment's.
 */
export const DISTRIBUTION_ID_PARAMETER = crossRegionParameterName(
  "frontdoor",
  "distribution-id",
);

/** The log group of the function that writes the parameter above. */
export function distributionIdWriterLogGroupName(environment: string): string {
  return `/flex/frontdoor/${environment}/distribution-id-writer`;
}
