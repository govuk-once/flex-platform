import { describe, expect, expectTypeOf, it } from "vitest";

import { type ErrorRuling } from "./errors.ts";
import { ERROR_CODES, isErrorCode } from "./index.ts";

const signalOf = (code: keyof typeof ERROR_CODES) => ERROR_CODES[code].signal;

describe("ERROR_CODES", () => {
  // A domain's installed client refuses an answer whose code it doesn't know. So to add one: release
  // a client that knows it, have domains take that client, and only then have a gateway answer with
  // it. To remove one, have every gateway stop answering with it first.
  it("holds these codes, which every installed client was built with", () => {
    expect(Object.keys(ERROR_CODES).toSorted()).toEqual([
      "INTERNAL",
      "INVALID_INPUT",
      "NOT_FOUND",
      "OPERATION_NOT_FOUND",
      "RATE_LIMITED",
      "SECURE_SIGNATURE_INVALID",
      "UNAUTHENTICATED",
      "UPSTREAM_CONTRACT_VIOLATION",
      "UPSTREAM_ERROR",
      "UPSTREAM_REJECTED",
      "UPSTREAM_TIMEOUT",
      "UPSTREAM_UNAVAILABLE",
    ]);
  });

  it("gives every code a ruling", () => {
    expectTypeOf(ERROR_CODES).toExtend<Readonly<Record<string, ErrorRuling>>>();
  });

  it("counts an upstream's own answer as a response, not a failure", () => {
    expect(signalOf("NOT_FOUND")).toBe("upstream_success");
    expect(signalOf("UPSTREAM_REJECTED")).toBe("upstream_success");
  });

  it("counts contract violations and timeouts as failures", () => {
    expect(signalOf("UPSTREAM_CONTRACT_VIOLATION")).toBe("upstream_failure");
    expect(signalOf("UPSTREAM_TIMEOUT")).toBe("upstream_failure");
  });

  // A control's own output is never fed back into it.
  it("keeps the gateway's own controls, its rate limit and its breaker, neutral to upstream health", () => {
    expect(signalOf("RATE_LIMITED")).toBe("none");
    expect(signalOf("UPSTREAM_UNAVAILABLE")).toBe("none");
  });
});

describe("isErrorCode", () => {
  it("takes a code", () => {
    expect(isErrorCode("NOT_FOUND")).toBe(true);
  });

  it.each(["toString", "constructor", "not_found", 404, undefined])(
    "refuses %j, which no code is",
    (value) => {
      expect(isErrorCode(value)).toBe(false);
    },
  );
});
