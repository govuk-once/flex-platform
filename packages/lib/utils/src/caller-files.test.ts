import { afterEach, describe, expect, it } from "vitest";

import { callerFiles } from "./caller-files.ts";

const ORIGINAL_FORMATTER = Object.getOwnPropertyDescriptor(
  Error,
  "prepareStackTrace",
);

afterEach(() => {
  if (ORIGINAL_FORMATTER !== undefined) {
    Object.defineProperty(Error, "prepareStackTrace", ORIGINAL_FORMATTER);
  }
});

const THIS_FILE = new URL(import.meta.url).pathname;

const called = () => callerFiles();

describe("callerFiles", () => {
  it("names the files on the way to it, nearest first", () => {
    const files = called();

    expect(files[0]).toMatch(/caller-files\.ts$/);
    expect(files).toContain(THIS_FILE);
  });

  it("names a caller that awaited it", async () => {
    const later = async () => {
      await Promise.resolve();
      return callerFiles();
    };

    expect(await later()).toContain(THIS_FILE);
  });

  it("sets back the stack's depth and the formatter it found", () => {
    const limit = Error.stackTraceLimit;
    const formatter = Object.getOwnPropertyDescriptor(
      Error,
      "prepareStackTrace",
    );

    called();

    expect(Error.stackTraceLimit).toBe(limit);
    expect(Object.getOwnPropertyDescriptor(Error, "prepareStackTrace")).toEqual(
      formatter,
    );
  });

  it("reaches past more frames than the stack usually keeps", () => {
    const deep = (depth: number): string[] =>
      depth === 0 ? called() : deep(depth - 1);

    expect(deep(Error.stackTraceLimit + 20)).toContain(THIS_FILE);
  });

  it("names none without a formatter to read the frames through", () => {
    Object.defineProperty(Error, "prepareStackTrace", {
      value: undefined,
      writable: true,
      configurable: true,
    });

    expect(called()).toEqual([]);
  });
});
