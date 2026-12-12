import { describe, expect, it } from "vitest";

import { externalTo } from "./external-to.ts";

describe("externalTo", () => {
  const external = externalTo(["pino", "@aws-sdk/client-lambda"]);

  it("leaves a named package as an import", () => {
    expect(external("pino")).toBe(true);
    expect(external("@aws-sdk/client-lambda")).toBe(true);
  });

  it("leaves a module of a named package as an import", () => {
    expect(external("pino/file")).toBe(true);
  });

  it("bundles a package whose name only starts with a named one", () => {
    expect(external("pino-pretty")).toBe(false);
    expect(external("@aws-sdk/client-lambda-extra")).toBe(false);
  });

  it("bundles an unrelated package", () => {
    expect(external("zod")).toBe(false);
  });
});
