// What a release of a bundle as a version would do, worked out from what the tables hold, for a
// pipeline that asks before it releases. Nothing here is what decides a release: the upload
// refuses a version that names another bundle, and the release worker refuses a release `live` is
// ahead of, each as it happens.

import { compareBundleVersions } from "@repo/utils/compare-bundle-versions";

import type { Planned } from "./bundle.ts";

/**
 * What a release would do, the first that applies, in the order a release would meet them:
 *
 * - `held`: the version names another bundle, so the upload would be refused.
 * - `superseded`: `live` holds a later version, so the release would be refused.
 * - `live`: `live` holds this version. A release would publish nothing new, unless what the
 *   platform sets for the function has changed.
 * - `release`: `live` holds an earlier version, or none, so the release would move it.
 */
export type PlanOutcome = "held" | "superseded" | "live" | "release";

/** The plan's answer for a bundle and a version, for a domain in an environment. */
export interface Plan extends Planned {
  readonly environment: string;
  readonly domain: string;
  readonly outcome: PlanOutcome;
  /** The version the release table says is on `live`, where it records one. */
  readonly liveVersion: string | undefined;
}

/**
 * @param held The hash of the bundle the version names already, if it names one.
 * @param liveVersion The version on `live`, if the release table records one.
 */
export function planOutcome(
  asked: Planned,
  held: string | undefined,
  liveVersion: string | undefined,
): PlanOutcome {
  if (held !== undefined && held !== asked.sha256) return "held";
  if (liveVersion === undefined) return "release";
  const order = compareBundleVersions(liveVersion, asked.version);
  if (order > 0) return "superseded";
  return order === 0 ? "live" : "release";
}
