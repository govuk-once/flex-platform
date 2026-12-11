// What GuardDuty Malware Protection for S3 says of a bundle. It scans each object as it is
// uploaded, then tags the object with what it found. The code bucket's policy lets no other
// principal write the tag, and nobody remove it, so the tag is GuardDuty's word.

/** The tag GuardDuty puts on each object it has scanned. */
export const SCAN_STATUS_TAG = "GuardDutyMalwareScanStatus";

/** The tag's value for an object GuardDuty found nothing in: the only one a bundle is read with. */
export const SCAN_CLEAN = "NO_THREATS_FOUND";

/** Every value GuardDuty gives the tag. */
export const SCAN_STATUSES = [
  SCAN_CLEAN,
  "THREATS_FOUND",
  "UNSUPPORTED",
  "ACCESS_DENIED",
  "FAILED",
] as const;

export type ScanStatus = (typeof SCAN_STATUSES)[number];

const KNOWN: ReadonlySet<string> = new Set(SCAN_STATUSES);

export function isScanStatus(value: string): value is ScanStatus {
  return KNOWN.has(value);
}
