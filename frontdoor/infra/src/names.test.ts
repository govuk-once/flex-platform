import { describe, expect, it } from "vitest";

import {
  accessLogsName,
  DISTRIBUTION_ID_PARAMETER,
  distributionIdWriterLogGroupName,
  edgeRoleName,
  JWKS_ORIGIN_HOST_PARAMETER,
  jwksCachePolicyName,
  jwksFunctionName,
  jwksInvalidationAlarmName,
  jwksInvalidationFunctionName,
  jwksInvalidationLogGroupName,
  jwksInvalidationPolicyName,
  jwksInvalidationRoleName,
  jwksLogGroupName,
  jwksOriginAccessControlName,
  jwksOriginHostWriterLogGroupName,
  jwksResponseHeadersPolicyName,
  jwksRoleName,
  keyRotationAlarmName,
  keyRotationFunctionName,
  keyRotationLogGroupName,
  keyRotationMissedAlarmName,
  keyRotationRoleName,
  keyRotationScheduleRoleName,
  originRequestFunctionName,
  originRequestLogGroupName,
  originRequestLogsPolicyName,
  originRequestPolicyName,
  privateKeysTableName,
  publicKeysTableName,
  pushIdSecretName,
  responseHeadersPolicyName,
  viewerRequestFunctionName,
  webAclName,
  wrappingKeyAliasName,
} from "./names.ts";

describe("names", () => {
  it("name a kind of key's tables for the kind", () => {
    expect(privateKeysTableName("sandbox", "caller-token")).toBe(
      "frontdoor-sandbox-caller-token-private-keys",
    );
    expect(publicKeysTableName("sandbox", "caller-token")).toBe(
      "frontdoor-sandbox-caller-token-public-keys",
    );
  });

  it("name a kind of key's KMS key, rotation and tables for the kind", () => {
    expect(wrappingKeyAliasName("sandbox", "sealing")).toBe(
      "alias/frontdoor-sandbox-sealing",
    );
    expect(privateKeysTableName("sandbox", "sealing")).toBe(
      "frontdoor-sandbox-sealing-private-keys",
    );
    expect(publicKeysTableName("sandbox", "sealing")).toBe(
      "frontdoor-sandbox-sealing-public-keys",
    );
    expect(keyRotationFunctionName("sandbox", "sealing")).toBe(
      "frontdoor-sandbox-sealing-key-rotation",
    );
    expect(keyRotationRoleName("sandbox", "sealing")).toBe(
      "frontdoor-sandbox-sealing-key-rotation",
    );
    expect(keyRotationScheduleRoleName("sandbox", "sealing")).toBe(
      "frontdoor-sandbox-sealing-key-rotation-schedule",
    );
    expect(keyRotationAlarmName("sandbox", "sealing")).toBe(
      "frontdoor-sandbox-sealing-key-rotation-failed",
    );
    expect(keyRotationMissedAlarmName("sandbox", "sealing")).toBe(
      "frontdoor-sandbox-sealing-key-rotation-missed",
    );
    expect(keyRotationLogGroupName("sandbox", "sealing")).toBe(
      "/flex/frontdoor/sandbox/sealing-key-rotation",
    );
  });

  it("name the JWKS function, what the distribution reaches it with, and where its host is written", () => {
    expect(jwksFunctionName("sandbox")).toBe("frontdoor-sandbox-jwks");
    expect(jwksRoleName("sandbox")).toBe("frontdoor-sandbox-jwks");
    expect(jwksLogGroupName("sandbox")).toBe("/flex/frontdoor/sandbox/jwks");
    expect(jwksCachePolicyName("sandbox")).toBe("frontdoor-sandbox-jwks");
    expect(jwksResponseHeadersPolicyName("sandbox")).toBe(
      "frontdoor-sandbox-jwks-response-headers",
    );
    expect(jwksOriginAccessControlName("sandbox")).toBe(
      "frontdoor-sandbox-jwks",
    );
    expect(JWKS_ORIGIN_HOST_PARAMETER).toBe(
      "/flex/cross-region/frontdoor/jwks-origin-host",
    );
    expect(jwksOriginHostWriterLogGroupName("sandbox")).toBe(
      "/flex/frontdoor/sandbox/jwks-origin-host-writer",
    );
  });

  it("name the JWKS invalidation function, what lets it invalidate, and where the distribution's ID is written", () => {
    expect(jwksInvalidationFunctionName("sandbox")).toBe(
      "frontdoor-sandbox-jwks-invalidation",
    );
    expect(jwksInvalidationRoleName("sandbox")).toBe(
      "frontdoor-sandbox-jwks-invalidation",
    );
    expect(jwksInvalidationLogGroupName("sandbox")).toBe(
      "/flex/frontdoor/sandbox/jwks-invalidation",
    );
    expect(jwksInvalidationAlarmName("sandbox")).toBe(
      "frontdoor-sandbox-jwks-invalidation-failed",
    );
    expect(jwksInvalidationPolicyName("sandbox")).toBe(
      "frontdoor-sandbox-jwks-invalidation",
    );
    expect(DISTRIBUTION_ID_PARAMETER).toBe(
      "/flex/cross-region/frontdoor/distribution-id",
    );
    expect(distributionIdWriterLogGroupName("sandbox")).toBe(
      "/flex/frontdoor/sandbox/distribution-id-writer",
    );
  });

  it("derive from the environment's name alone", () => {
    expect(webAclName("sandbox")).toBe("frontdoor-sandbox-web-acl");
    expect(accessLogsName("sandbox")).toBe("frontdoor-sandbox-access-logs");
    expect(viewerRequestFunctionName("sandbox")).toBe(
      "frontdoor-sandbox-viewer-request",
    );
    expect(originRequestFunctionName("sandbox")).toBe(
      "frontdoor-sandbox-origin-request",
    );
    expect(originRequestPolicyName("sandbox")).toBe(
      "frontdoor-sandbox-forwarded-headers",
    );
    expect(responseHeadersPolicyName("sandbox")).toBe(
      "frontdoor-sandbox-response-headers",
    );
    expect(edgeRoleName("sandbox")).toBe("frontdoor-sandbox-edge");
    expect(keyRotationRoleName("sandbox", "caller-token")).toBe(
      "frontdoor-sandbox-caller-token-key-rotation",
    );
    expect(keyRotationFunctionName("sandbox", "caller-token")).toBe(
      "frontdoor-sandbox-caller-token-key-rotation",
    );
    expect(keyRotationScheduleRoleName("sandbox", "caller-token")).toBe(
      "frontdoor-sandbox-caller-token-key-rotation-schedule",
    );
    expect(keyRotationAlarmName("sandbox", "caller-token")).toBe(
      "frontdoor-sandbox-caller-token-key-rotation-failed",
    );
    expect(keyRotationMissedAlarmName("sandbox", "caller-token")).toBe(
      "frontdoor-sandbox-caller-token-key-rotation-missed",
    );
    expect(keyRotationLogGroupName("sandbox", "caller-token")).toBe(
      "/flex/frontdoor/sandbox/caller-token-key-rotation",
    );
    expect(wrappingKeyAliasName("sandbox", "caller-token")).toBe(
      "alias/frontdoor-sandbox-caller-token",
    );
    expect(pushIdSecretName("sandbox")).toBe(
      "frontdoor-sandbox-push-id-secret",
    );
    expect(originRequestLogGroupName("sandbox")).toBe(
      "/flex/frontdoor/sandbox/origin-request",
    );
    expect(originRequestLogsPolicyName("sandbox", "eu-west-2")).toBe(
      "frontdoor-sandbox-origin-request-logs-eu-west-2",
    );
  });
});
