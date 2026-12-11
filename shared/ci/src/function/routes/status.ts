import { bundleKey } from "@repo/shared-common";
import { isReleaseId } from "@repo/shared-release";
import { heldValue } from "@repo/utils/held-value";

import { notFound, releaseStatus } from "../responses.ts";
import type { RouteHandler } from "../router.ts";
import { logOutcome } from "../telemetry.ts";

// Answers how a release went, as the release table records it: one of the domain's the pipeline
// is allowed for, in that environment, since the table keeps a release under both. Any
// environment, publishing or not, since every release is recorded. With it, what GuardDuty has
// tagged the release's bundle, read from the bundle as the answer is made.
export const status: RouteHandler = async (
  options,
  { traceId, target, params, details, request },
) => {
  // Still the caller's: only an ID of a release's form is looked up or logged.
  const releaseId = heldValue(params, "releaseId");
  if (!isReleaseId(releaseId)) {
    logOutcome("ci_release_status_unknown", request(), {
      ...details,
      reason: "release-id",
    });
    return notFound(traceId);
  }

  // A release recorded before releases had versions doesn't read, and is answered as none.
  const record = await options.findRelease({ ...target, id: releaseId });
  if (record === undefined) {
    logOutcome("ci_release_status_unknown", request(), {
      ...details,
      releaseId,
    });
    return notFound(traceId);
  }

  // A tag that can't be read fails the answer, as any failure does: an answer with no scan would
  // read as a bundle not yet scanned. The pipeline asks again.
  const scanStatus = await options.findScan(
    bundleKey(record.domain, record.sha256),
    record.versionId,
  );
  logOutcome("ci_release_status", request(), {
    ...details,
    releaseId,
    status: record.status,
    ...(scanStatus !== undefined && { scanStatus }),
  });
  return releaseStatus(traceId, record, scanStatus);
};
