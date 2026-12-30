import { describe, expect, it } from "vitest";

import {
  isAccountId,
  isBucketName,
  isCommit,
  isGithubId,
  isRegion,
  isTableName,
} from "./forms.ts";

describe("isBucketName", () => {
  it("takes a name an object's address can hold", () => {
    expect(isBucketName("shared-domain-code-000000000000")).toBe(true);
    expect(isBucketName("abc")).toBe(true);
  });

  it.each(["", "ab", "has.dot", "Upper", "-starts", "ends-", "a".repeat(64)])(
    "refuses %o",
    (name) => {
      expect(isBucketName(name)).toBe(false);
    },
  );
});

describe("isRegion", () => {
  it.each(["eu-west-2", "us-east-1", "ap-southeast-2", "us-gov-west-1"])(
    "takes %s",
    (region) => {
      expect(isRegion(region)).toBe(true);
    },
  );

  it.each(["", "eu-west", "EU-WEST-2", "eu_west_2", "eu-west-22"])(
    "refuses %o",
    (region) => {
      expect(isRegion(region)).toBe(false);
    },
  );
});

describe("isAccountId", () => {
  it("takes 12 digits, a leading zero included", () => {
    expect(isAccountId("012345678901")).toBe(true);
  });

  it.each(["", "12345678901", "1234567890123", "12345678901a"])(
    "refuses %o",
    (account) => {
      expect(isAccountId(account)).toBe(false);
    },
  );
});

describe("isTableName", () => {
  it("takes what DynamoDB takes", () => {
    expect(isTableName("shared-releases")).toBe(true);
    expect(isTableName("A_b.c-9")).toBe(true);
  });

  it.each(["", "ab", "has space", "has/slash", "a".repeat(256)])(
    "refuses %o",
    (name) => {
      expect(isTableName(name)).toBe(false);
    },
  );
});

describe("isGithubId", () => {
  it("takes digits, as a token's claim holds an ID", () => {
    expect(isGithubId("1")).toBe(true);
    expect(isGithubId("12345678901")).toBe(true);
  });

  it.each(["", "12a", "-1", "1.5", " 1", "1".repeat(21)])(
    "refuses %o",
    (id) => {
      expect(isGithubId(id)).toBe(false);
    },
  );
});

describe("isCommit", () => {
  it("takes a SHA-1 or a SHA-256, in lowercase hex", () => {
    expect(isCommit("0123456789abcdef0123456789abcdef01234567")).toBe(true);
    expect(isCommit("a".repeat(64))).toBe(true);
  });

  it.each(["", "a".repeat(39), "a".repeat(41), "A".repeat(40), "g".repeat(40)])(
    "refuses %o",
    (commit) => {
      expect(isCommit(commit)).toBe(false);
    },
  );
});
