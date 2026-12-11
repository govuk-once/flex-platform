import { describe, expect, it } from "vitest";

import {
  assertGatewayId,
  assertScheduleName,
  gatewayFunctionName,
  gatewayFunctionPrefix,
  gatewayMockFunctionName,
} from "./names.ts";

const INVALID_NAMES = [
  "",
  "Udp",
  "1udp",
  "udp-",
  "udp_v2",
  "udp:live",
  "../udp",
  "a".repeat(33),
];

describe("gatewayFunctionName", () => {
  it("names the function from the environment and the gateway's id", () => {
    expect(gatewayFunctionName("production", "udp")).toBe(
      "gateway-production-udp",
    );
    expect(gatewayFunctionName("development", "dvla-vehicles")).toBe(
      "gateway-development-dvla-vehicles",
    );
  });

  it("accepts a name whose mock's is up to Lambda's limit", () => {
    const name = gatewayFunctionName("e".repeat(18), "g".repeat(32));
    expect(name).toHaveLength(59);
  });

  // The mock's name is five characters longer, so the gateway's own may not use them.
  it("refuses a name whose mock's is beyond Lambda's limit", () => {
    expect(() => gatewayFunctionName("e".repeat(19), "g".repeat(32))).toThrow(
      /mock's, is longer than Lambda's 64 characters/,
    );
  });

  it.each(INVALID_NAMES)("refuses the gateway id %j", (id) => {
    expect(() => gatewayFunctionName("production", id)).toThrow(
      /The gateway id .* must be/,
    );
  });

  it.each(INVALID_NAMES)("refuses the environment %j", (environment) => {
    expect(() => gatewayFunctionName(environment, "udp")).toThrow(
      /The environment .* must be/,
    );
  });
});

describe("gatewayMockFunctionName", () => {
  it("names the mock beside the gateway, under the same prefix", () => {
    expect(gatewayMockFunctionName("production", "udp")).toBe(
      "gateway-production-udp-mock",
    );
  });

  it("is up to Lambda's limit wherever the gateway's name is valid", () => {
    expect(
      gatewayMockFunctionName("e".repeat(18), "g".repeat(32)),
    ).toHaveLength(64);
  });
});

describe("gatewayFunctionPrefix", () => {
  it("starts every gateway's function name in the environment", () => {
    expect(gatewayFunctionPrefix("production")).toBe("gateway-production-");
    expect(
      gatewayFunctionName("production", "udp").startsWith(
        gatewayFunctionPrefix("production"),
      ),
    ).toBe(true);
  });

  it.each(INVALID_NAMES)("refuses the environment %j", (environment) => {
    expect(() => gatewayFunctionPrefix(environment)).toThrow(
      /The environment .* must be/,
    );
  });
});

describe("assertGatewayId", () => {
  it("accepts an id of 1 to 32 characters", () => {
    expect(() => assertGatewayId("a")).not.toThrow();
    expect(() => assertGatewayId("a".repeat(32))).not.toThrow();
  });

  it.each(INVALID_NAMES)("refuses %j", (id) => {
    expect(() => assertGatewayId(id)).toThrow(/The gateway id .* must be/);
  });

  it("refuses an id that would name another gateway's mock", () => {
    expect(() => assertGatewayId("udp-mock")).toThrow(
      'The gateway id "udp-mock" ends in "-mock", which would name another gateway\'s mock.',
    );
    expect(() => assertGatewayId("mock")).not.toThrow();
    expect(() => assertGatewayId("udp-mocks")).not.toThrow();
  });
});

describe("assertScheduleName", () => {
  it.each(["tidy", "rotateCredentials", "a1", "a".repeat(24)])(
    "accepts %s",
    (name) => {
      expect(() => {
        assertScheduleName(name);
      }).not.toThrow();
    },
  );

  it.each([
    "",
    "Tidy",
    "1tidy",
    "rotate-credentials",
    "rotate_credentials",
    "../tidy",
    "a".repeat(25),
  ])("refuses %j", (name) => {
    expect(() => {
      assertScheduleName(name);
    }).toThrow(/must be 1 to 24 letters and digits/);
  });
});
