import { describe, expect, it, vi } from "vitest";

import { writeAccessLog } from "./access-log.ts";

const logCustomData = vi.hoisted(() => vi.fn<(value: string) => void>());
vi.mock("cloudfront", () => ({ default: { logCustomData } }));

describe("writeAccessLog", () => {
  it("writes the value into the request's access log record", () => {
    writeAccessLog("1-6b49d200-0123456789abcdef01234567");

    expect(logCustomData).toHaveBeenCalledExactlyOnceWith(
      "1-6b49d200-0123456789abcdef01234567",
    );
  });
});
