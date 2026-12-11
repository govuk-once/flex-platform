// What the shared account's functions and its infrastructure share: the pipeline API, the release
// workers and the CloudFront Function in front of the API. No function's package depends on
// another's, so what two of them rely on is here.
//
// The token's header is `./ci-token`, an entry of its own, because the CloudFront Function bundles
// it. A release's request and message are `./release-request` and the release table is
// `./release-table`, so only what reads the table brings DynamoDB's client with it. What the
// section's tests share is `./testing`.
export { bundleKey } from "./bundle-key.ts";
export {
  isBucketName,
  isCommit,
  isGithubId,
  isRegion,
  isTableName,
} from "./forms.ts";
export { isReleaseId, releaseRequestedAt } from "./release-id.ts";
export {
  isScanStatus,
  SCAN_CLEAN,
  SCAN_STATUS_TAG,
  SCAN_STATUSES,
  type ScanStatus,
} from "./scan-status.ts";
