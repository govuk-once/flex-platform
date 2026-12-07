import { assert, describe, expect, it } from "vitest";

import { GatewayError } from "./errors.ts";
import { compileBindings, fillSecureBindings } from "./secure.ts";

const ME = { pairwiseId: "user-me", service: "app", pushId: "push-me" };

function expectSent(fn: () => unknown): GatewayError {
  try {
    fn();
  } catch (err) {
    assert.instanceOf(err, GatewayError);
    expect(err.code).toBe("INVALID_INPUT");
    return err;
  }
  throw new Error("expected INVALID_INPUT, nothing was thrown");
}

describe("compileBindings", () => {
  it("returns no bindings when none are configured", () => {
    expect(compileBindings(undefined)).toEqual([]);
    expect(compileBindings({})).toEqual([]);
  });

  it("splits the input path into segments", () => {
    expect(compileBindings({ "user.id": "pairwiseId" })).toEqual([
      { inputPath: "user.id", segments: ["user", "id"], claim: "pairwiseId" },
    ]);
  });

  it("rejects a wildcard path", () => {
    expect(() => compileBindings({ "users.*.id": "pairwiseId" })).toThrow(
      /must not contain a wildcard/,
    );
  });

  it.each(["__proto__", "payload.__proto__", "__proto__.appId"])(
    "rejects %j, which no schema can declare",
    (path) => {
      expect(() => compileBindings({ [path]: "pairwiseId" })).toThrow(
        /must not name "__proto__"/,
      );
    },
  );

  it("rejects a malformed path", () => {
    expect(() => compileBindings({ "a..b": "pairwiseId" })).toThrow(
      /Invalid field path/,
    );
  });

  it.each(["", "sub", "constructor", "__proto__"])(
    "rejects %j, which no caller token carries",
    (claim) => {
      expect(() => compileBindings({ userId: claim })).toThrow(
        /must name a caller token claim: pairwiseId/,
      );
    },
  );
});

describe("fillSecureBindings", () => {
  it("returns the input as it is when there are no bindings", () => {
    const input = { anything: "goes" };
    expect(fillSecureBindings([], input, ME)).toBe(input);
  });

  it("sets a bound field to its claim", () => {
    const bindings = compileBindings({
      userId: "pairwiseId",
      service: "service",
      pushId: "pushId",
    });
    expect(fillSecureBindings(bindings, { other: 1 }, ME)).toEqual({
      other: 1,
      userId: "user-me",
      service: "app",
      pushId: "push-me",
    });
  });

  it("sets a nested field, keeping what is beside it, and leaves the caller's input as it was", () => {
    const bindings = compileBindings({ "payload.data.pushId": "pushId" });
    const input = { payload: { data: { other: 1 }, kept: true } };

    expect(fillSecureBindings(bindings, input, ME)).toEqual({
      payload: { data: { other: 1, pushId: "push-me" }, kept: true },
    });
    expect(input).toEqual({ payload: { data: { other: 1 }, kept: true } });
  });

  it("refuses a bound field the caller sent, even with the claim's own value", () => {
    const bindings = compileBindings({ userId: "pairwiseId" });
    expectSent(() =>
      fillSecureBindings(bindings, { userId: "user-someone-else" }, ME),
    );
    expectSent(() => fillSecureBindings(bindings, { userId: "user-me" }, ME));
    expectSent(() => fillSecureBindings(bindings, { userId: null }, ME));
  });

  it("refuses a nested bound field the caller sent", () => {
    const bindings = compileBindings({ "payload.appId": "pairwiseId" });
    expectSent(() =>
      fillSecureBindings(bindings, { payload: { appId: "other" } }, ME),
    );
  });

  it("creates an absent parent, however deep", () => {
    const bindings = compileBindings({ "payload.data.pushId": "pushId" });
    expect(fillSecureBindings(bindings, {}, ME)).toEqual({
      payload: { data: { pushId: "push-me" } },
    });
    expect(fillSecureBindings(bindings, { payload: { other: 1 } }, ME)).toEqual(
      { payload: { other: 1, data: { pushId: "push-me" } } },
    );
  });

  it("leaves a parent that is not an object for validation to refuse", () => {
    const bindings = compileBindings({ "payload.appId": "pairwiseId" });
    for (const input of [{ payload: "x" }, { payload: [] }, null, "x"]) {
      expect(fillSecureBindings(bindings, input, ME)).toEqual(input);
    }
  });

  it("sets an own field, never an inherited one, under a name every object inherits", () => {
    const bindings = compileBindings({
      constructor: "pairwiseId",
      "payload.toString": "service",
    });
    const filled: unknown = fillSecureBindings(
      bindings,
      JSON.parse('{ "payload": {} }'),
      ME,
    );

    assert.isObject(filled);
    expect(Object.getOwnPropertyDescriptor(filled, "constructor")?.value).toBe(
      "user-me",
    );
    expect(filled).toMatchObject({ payload: { toString: "app" } });
  });

  it("never names the values in the error message", () => {
    // Diagnostic messages reach logs, so they carry paths and claims only.
    const bindings = compileBindings({ userId: "pairwiseId" });
    const err = expectSent(() =>
      fillSecureBindings(
        bindings,
        { userId: "SYNTHETIC_OTHER" },
        { ...ME, pairwiseId: "SYNTHETIC_ME" },
      ),
    );

    expect(err.message).not.toContain("SYNTHETIC");
    expect(err.message).toContain("pairwiseId");
  });
});
