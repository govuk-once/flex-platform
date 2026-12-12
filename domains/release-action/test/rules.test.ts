import { isPlatformName as platformsName } from "@repo/cloudfront-js-utils/is-platform-name";
import {
  CI_TOKEN_HEADER as platformsTokenHeader,
  CORRELATION_ID_HEADER as platformsCorrelationIdHeader,
} from "@repo/platform-contract/headers";
import { isReleaseId as platformsReleaseId } from "@repo/shared-common";
import { isBundleVersion as platformsVersion } from "@repo/utils/is-bundle-version";
import { describe, expect, it } from "vitest";

import {
  CI_TOKEN_HEADER,
  CORRELATION_ID_HEADER,
  isBundleVersion,
  isPlatformName,
  isReleaseId,
} from "../src/rules.js";

// Nothing is installed where the action runs, so it writes these rules out again. Each must
// answer as the platform's does: a looser one would send what the platform refuses, and a
// stricter one would refuse what the platform takes.
describe("the action's rules", () => {
  it.each([
    "example",
    "a",
    "a1",
    "my-domain",
    "a".repeat(32),
    "a".repeat(33),
    "",
    "1a",
    "-a",
    "a-",
    "A",
    "a_b",
    "a.b",
    "a/b",
    "a\n",
  ])("takes %j as a name when the platform does", (value) => {
    expect(isPlatformName(value)).toBe(platformsName(value));
  });

  it.each([
    "1.4.2",
    "0.0.0",
    "1.10.0",
    "123456789.0.0",
    "1234567890.0.0",
    "v1.4.2",
    "1.4",
    "1.4.2.1",
    "1.4.2-rc.1",
    "1.4.2+abc",
    "01.4.2",
    "1.4.2 ",
    "1.4.2\n",
    "",
  ])("takes %j as a version when the platform does", (value) => {
    expect(isBundleVersion(value)).toBe(platformsVersion(value));
  });

  it.each([
    "0193a1b2-c3d4-7e5f-8a6b-0123456789ab",
    "0193a1b2-c3d4-4e5f-8a6b-0123456789ab",
    "0193a1b2-c3d4-7e5f-7a6b-0123456789ab",
    "0193A1B2-C3D4-7E5F-8A6B-0123456789AB",
    "0193a1b2-c3d4-7e5f-8a6b-0123456789ab/x",
    "../uploads",
    "",
  ])("takes %j as a release's ID when the platform does", (value) => {
    expect(isReleaseId(value)).toBe(platformsReleaseId(value));
  });

  it("names the pipeline API's headers as the platform does", () => {
    expect(CI_TOKEN_HEADER).toBe(platformsTokenHeader);
    expect(CORRELATION_ID_HEADER).toBe(platformsCorrelationIdHeader);
  });
});
