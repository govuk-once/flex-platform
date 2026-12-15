import { bundleKey } from "@repo/shared-common";

import { planOf } from "../bundle.ts";
import { planOutcome } from "../plan.ts";
import { badRequest, notAccepted, releasePlan } from "../responses.ts";
import type { RouteHandler } from "../router.ts";
import { logOutcome } from "../telemetry.ts";

// Answers what a release of a bundle as a version would do, and changes nothing: it reads the
// version from the artefacts table and what is live from the release table, claims no version,
// signs nothing and queues nothing. So it answers any job of the domain's repository, a pull
// request's among them, and tells it only of the repository's own domain.
//
// Where the environment takes no releases, it answers as a release would.
export const plan: RouteHandler = async (
  options,
  { event, traceId, target, details, request },
) => {
  if (!options.publishes(target.environment)) {
    logOutcome("ci_plan_not_accepted", request(), details);
    return notAccepted(traceId, "releases");
  }
  const asked = planOf(event);
  if (typeof asked === "string") {
    logOutcome("ci_plan_invalid", request(), { ...details, reason: asked });
    return badRequest(traceId);
  }

  const [held, liveVersion] = await Promise.all([
    options.findArtefact(target.domain, asked.version),
    options.findLiveVersion(target.environment, target.domain),
  ]);
  const outcome = planOutcome(asked, held, liveVersion);
  logOutcome("ci_plan", request(), {
    ...details,
    version: asked.version,
    key: bundleKey(target.domain, asked.sha256),
    plan: outcome,
    ...(liveVersion !== undefined && { liveVersion }),
  });
  return releasePlan(traceId, { ...target, ...asked, outcome, liveVersion });
};
