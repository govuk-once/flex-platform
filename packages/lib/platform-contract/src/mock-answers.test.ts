import { describe, expect, it } from "vitest";

import {
  isMockAnswerChoice,
  isMockAnswerName,
  mockGatewaysHeader,
} from "./mock-answers.ts";

describe("isMockAnswerName", () => {
  it("takes lowercase words after the prefix, and nothing else", () => {
    expect(
      ["mock-no-push-id", "mock-2"].filter((name) => isMockAnswerName(name)),
    ).toEqual(["mock-no-push-id", "mock-2"]);
    expect(
      ["mock", "mock-", "mock--a", "mock-A", "no-push-id", "mock-a ", ""].some(
        (name) => isMockAnswerName(name),
      ),
    ).toBe(false);
  });
});

describe("isMockAnswerChoice", () => {
  it("takes an operation with an error code or an answer's name", () => {
    expect(isMockAnswerChoice("getUser", "NOT_FOUND")).toBe(true);
    expect(isMockAnswerChoice("getUser", "mock-no-push-id")).toBe(true);
  });

  it.each([
    ["", "NOT_FOUND"],
    ["get-user", "NOT_FOUND"],
    ["1getUser", "NOT_FOUND"],
    ["getUser", ""],
    ["getUser", "not_found"],
    ["getUser", "NOT_FOUND_"],
    ["getUser", "someone@example.test"],
  ])("refuses %j answering %j", (operation, answer) => {
    expect(isMockAnswerChoice(operation, answer)).toBe(false);
  });
});

describe("mockGatewaysHeader", () => {
  it("lists the gateways, each with the answers chosen for it", () => {
    expect(
      mockGatewaysHeader(["udp", "uns"], {
        udp: { getUser: "NOT_FOUND", getTopics: "mock-none" },
      }),
    ).toBe("udp;getUser=NOT_FOUND;getTopics=mock-none,uns");
  });

  it("lists the gateways alone when no answer is chosen", () => {
    expect(mockGatewaysHeader(["udp", "uns"], {})).toBe("udp,uns");
  });

  it("leaves out an answer for a gateway it doesn't list", () => {
    expect(mockGatewaysHeader(["uns"], { udp: { getUser: "NOT_FOUND" } })).toBe(
      "uns",
    );
  });
});
