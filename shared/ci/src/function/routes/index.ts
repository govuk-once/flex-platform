import type { RouteDefinition } from "../router.ts";
import { plan } from "./plan.ts";
import { release } from "./release.ts";
import { status } from "./status.ts";
import { testUsers } from "./test-users.ts";
import { upload } from "./upload.ts";

/**
 * Every route the API answers. Each path names an environment and a domain, which the pipeline
 * must be allowed for before the route's handler runs. Only the plan answers a job outside the
 * path's GitHub environment: it changes nothing.
 */
export const ROUTES: readonly RouteDefinition[] = [
  {
    method: "POST",
    path: "/ci/environments/{environment}/domains/{domain}/uploads",
    job: "in-environment",
    handle: upload,
  },
  {
    method: "POST",
    path: "/ci/environments/{environment}/domains/{domain}/releases",
    job: "in-environment",
    handle: release,
  },
  {
    method: "GET",
    path: "/ci/environments/{environment}/domains/{domain}/releases/{releaseId}",
    job: "in-environment",
    handle: status,
  },
  {
    method: "POST",
    path: "/ci/environments/{environment}/domains/{domain}/test-users",
    job: "in-environment",
    handle: testUsers,
  },
  {
    method: "POST",
    path: "/ci/environments/{environment}/domains/{domain}/plans",
    job: "in-repository",
    handle: plan,
  },
];
