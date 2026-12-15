import { describe, expect, it } from "vitest";

import { planOutcome } from "./plan.ts";

const SHA256 =
  "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";

const OTHER =
  "2c26b46b68ffc68ff99b453c1d30413413422d706483bfa0f98a5e886266e7ae";

const ASKED = { version: "1.4.2", sha256: SHA256 };

describe("planOutcome", () => {
  it.each([
    // The upload comes first in a release, so a version that names another bundle is held
    // whatever `live` holds.
    ["held", OTHER, undefined],
    ["held", OTHER, "1.4.1"],
    ["held", OTHER, "1.4.2"],
    ["held", OTHER, "2.0.0"],
    ["superseded", undefined, "1.4.3"],
    ["superseded", SHA256, "1.4.3"],
    // By number, not as text.
    ["superseded", SHA256, "1.10.0"],
    ["live", SHA256, "1.4.2"],
    ["release", undefined, undefined],
    ["release", SHA256, undefined],
    ["release", undefined, "1.4.1"],
    ["release", SHA256, "1.4.1"],
    ["release", SHA256, "0.99.99"],
  ] as const)(
    "is %s when the version names %s and live holds %s",
    (outcome, held, liveVersion) => {
      expect(planOutcome(ASKED, held, liveVersion)).toBe(outcome);
    },
  );
});
