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
  holdsScheduleNames,
  scheduleFailedAlarmName,
  scheduleFunctionName,
  scheduleFunctionPattern,
  scheduleLogGroupName,
  scheduleMissedAlarmName,
  scheduleRoleName,
  scheduleRolePattern,
  schedulerRoleName,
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

const glob = (pattern: string) =>
  new RegExp(`^${pattern.replaceAll("*", ".*")}$`);

describe("schedule names", () => {
  it("derives each of a schedule's names from its environment, its gateway's id and its name", () => {
    expect(scheduleFunctionName("prod", "dvla", "rotateCredentials")).toBe(
      "gateway-schedule-prod-dvla-rotateCredentials",
    );
    expect(scheduleRoleName("prod", "dvla", "rotateCredentials")).toBe(
      "gateway-schedule-prod-dvla-rotateCredentials-execution",
    );
    expect(schedulerRoleName("prod", "dvla", "rotateCredentials")).toBe(
      "gateway-schedule-prod-dvla-rotateCredentials-scheduler",
    );
    expect(scheduleFailedAlarmName("prod", "dvla", "rotateCredentials")).toBe(
      "gateway-schedule-prod-dvla-rotateCredentials-failed",
    );
    expect(scheduleMissedAlarmName("prod", "dvla", "rotateCredentials")).toBe(
      "gateway-schedule-prod-dvla-rotateCredentials-missed",
    );
    expect(scheduleLogGroupName("prod", "dvla", "rotateCredentials")).toBe(
      "/flex/gateway/prod/dvla/schedule/rotateCredentials",
    );
  });

  it("matches every schedule's function and role in the environment, and none of a gateway's", () => {
    const functions = scheduleFunctionPattern("prod");
    const roles = scheduleRolePattern("prod");
    expect(functions).toBe("gateway-schedule-prod-*");
    expect(roles).toBe("gateway-schedule-prod-*-execution");

    expect(scheduleFunctionName("prod", "dvla", "tidy")).toMatch(
      glob(functions),
    );
    expect(scheduleRoleName("prod", "dvla", "tidy")).toMatch(glob(roles));
    expect(schedulerRoleName("prod", "dvla", "tidy")).not.toMatch(glob(roles));
    expect(gatewayRoleName("prod", "dvla")).not.toMatch(glob(roles));
    expect(scheduleRoleName("staging", "dvla", "tidy")).not.toMatch(
      glob(roles),
    );
  });

  it("falls outside every gateway's names in the environment", () => {
    const name = scheduleFunctionName("prod", "dvla", "tidy");
    expect(name).not.toMatch(glob(gatewayFunctionPattern("prod")));
    expect(name).not.toMatch(glob(gatewaySecretPattern("prod")));
    expect(scheduleRoleName("prod", "dvla", "tidy")).not.toMatch(
      glob(gatewayRolePattern("prod")),
    );
  });

  it("would fall inside the gateways' names of an environment named for schedules, which config refuses", () => {
    const name = scheduleFunctionName("dev", "dvla", "tidy");
    expect(name).toMatch(glob(gatewayFunctionPattern("schedule")));
    expect(name).toMatch(glob(gatewayFunctionPattern("schedule-dev")));
    expect(holdsScheduleNames("schedule")).toBe(true);
    expect(holdsScheduleNames("schedule-dev")).toBe(true);
    expect(holdsScheduleNames("schedules")).toBe(false);
    expect(holdsScheduleNames("prod")).toBe(false);
  });

  it("refuses a name that would pass AWS's 64 characters", () => {
    // 11 characters for the environment and the id together, at a name of 24.
    const name = "a".repeat(24);
    expect(scheduleRoleName("prod", "dvla-ve", name)).toHaveLength(64);
    expect(() => scheduleRoleName("prod", "dvla-veh", name)).toThrow(
      /longer than AWS's 64 characters/,
    );
  });

  it("refuses a schedule name the gateway's configuration couldn't have", () => {
    expect(() => scheduleFunctionName("prod", "dvla", "rotate-key")).toThrow(
      /The schedule name "rotate-key" must be/,
    );
    expect(() => scheduleLogGroupName("prod", "dvla", "../tidy")).toThrow(
      /The schedule name/,
    );
  });
});
