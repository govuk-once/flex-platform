// What the shared account's functions and its infrastructure share: the pipeline API, the release
// workers and the CloudFront Function in front of the API. No function's package depends on
// another's, so what two of them rely on is here.
//
// The token's header is `./ci-token`, an entry of its own, because the CloudFront Function bundles
// it.
export { bundleKey } from "./bundle-key.ts";
export {
  isBucketName,
  isCommit,
  isGithubId,
  isRegion,
  isTableName,
} from "./forms.ts";
export {
  isScanStatus,
  SCAN_CLEAN,
  SCAN_STATUS_TAG,
  SCAN_STATUSES,
  type ScanStatus,
} from "./scan-status.ts";
