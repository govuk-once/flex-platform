import {
  gatewayFunctionName,
  gatewayMockFunctionName,
} from "@repo/gateway-core";
import { describe, expect, it } from "vitest";

import {
  gatewayAliasPattern,
  gatewayFunctionPattern,
  gatewayLogGroupName,
  gatewayMockLogGroupName,
  gatewayMockRoleName,
  gatewayRoleName,
  gatewayRolePattern,
  gatewaySecretName,
  gatewaySecretPattern,
} from "./names.ts";

describe("gateway names", () => {
  it("matches every gateway's function in the environment", () => {
    expect(gatewayFunctionPattern("production")).toBe("gateway-production-*");
    expect(gatewayFunctionName("production", "udp")).toMatch(
      /^gateway-production-/,
    );
  });

  it("matches every gateway's function by its live alias, and by nothing else", () => {
    const alias = gatewayAliasPattern("production");
    expect(alias).toBe("gateway-production-*:live");

    const glob = new RegExp(`^${alias.replaceAll("*", ".*")}$`);
    const name = gatewayFunctionName("production", "udp");
    expect(`${name}:live`).toMatch(glob);
    expect(name).not.toMatch(glob);
    expect(`${name}:1`).not.toMatch(glob);
    expect(`${name}:$LATEST`).not.toMatch(glob);
    // A domain invokes a mock as it does a gateway, with no grant of its own.
    expect(`${gatewayMockFunctionName("production", "udp")}:live`).toMatch(
      glob,
    );
  });

  it("matches every gateway's role and created secret in the environment, and nothing else of theirs", () => {
    const role = gatewayRolePattern("production");
    const secret = gatewaySecretPattern("production");
    expect(role).toBe("gateway-production-*-execution");
    expect(secret).toBe("gateway-production-*");

    const glob = (pattern: string) =>
      new RegExp(`^${pattern.replaceAll("*", ".*")}$`);
    expect(gatewayRoleName("production", "udp")).toMatch(glob(role));
    // So the caller token's key table lets a mock read it too.
    expect(gatewayMockRoleName("production", "udp")).toMatch(glob(role));
    expect(gatewaySecretName("production", "udp")).toMatch(glob(secret));
    expect("gateway-staging-udp-execution").not.toMatch(glob(role));
    expect("domain-production-udp-execution").not.toMatch(glob(role));
  });

  it("refuses an environment that cannot name a function", () => {
    expect(() => gatewayFunctionPattern("Production")).toThrow(
      /The environment .* must be/,
    );
    expect(() => gatewayAliasPattern("Production")).toThrow(
      /The environment .* must be/,
    );
    expect(() => gatewayRolePattern("Production")).toThrow(
      /The environment .* must be/,
    );
  });

  it("derives each of a gateway's names from its environment and id", () => {
    expect(gatewayRoleName("production", "udp")).toBe(
      "gateway-production-udp-execution",
    );
    expect(gatewayLogGroupName("production", "udp")).toBe(
      "/flex/gateway/production/udp/function",
    );
    expect(gatewaySecretName("production", "udp")).toBe(
      "gateway-production-udp",
    );
    expect(gatewayMockRoleName("production", "udp")).toBe(
      "gateway-production-udp-mock-execution",
    );
    expect(gatewayMockLogGroupName("production", "udp")).toBe(
      "/flex/gateway/production/udp/mock",
    );
  });

  it("refuses an id that cannot name a function", () => {
    expect(() => gatewayLogGroupName("production", "UDP")).toThrow(
      /The gateway id .* must be/,
    );
  });

  // 52 characters as a function: 62 as its role, which fits, and 67 as its mock's, which doesn't.
  it("refuses a gateway whose mock's role name is longer than IAM allows", () => {
    const environment = "e".repeat(11);
    const id = "a".repeat(32);
    expect(() => gatewayFunctionName(environment, id)).not.toThrow();
    expect(() => gatewayRoleName(environment, id)).toThrow(
      /-mock-execution is longer than IAM's 64/,
    );
    expect(() => gatewayMockRoleName(environment, id)).toThrow(
      /longer than IAM's 64/,
    );
  });
});
