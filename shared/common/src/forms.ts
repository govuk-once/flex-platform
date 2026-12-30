// The form of each value the shared account's functions are built with or handed, checked where
// it comes in. One form for each, so a value one function takes is a value the next one takes.

// No dots: S3's certificate covers one label, and the name sits in an upload's address.
const BUCKET_NAME = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;

/** Whether text is a bucket's name, as it sits in an object's address. */
export function isBucketName(value: string): boolean {
  return BUCKET_NAME.test(value);
}

const REGION = /^[a-z]{2}(?:-[a-z]+)+-\d$/;

/** Whether text has the form of an AWS region's name, such as `eu-west-2`. */
export function isRegion(value: string): boolean {
  return REGION.test(value);
}

const ACCOUNT_ID = /^\d{12}$/;

/** Whether text is an AWS account's ID: 12 digits. */
export function isAccountId(value: string): boolean {
  return ACCOUNT_ID.test(value);
}

const TABLE_NAME = /^[A-Za-z0-9_.-]{3,255}$/;

/** Whether text is what DynamoDB takes as a table's name. */
export function isTableName(value: string): boolean {
  return TABLE_NAME.test(value);
}

const GITHUB_ID = /^\d{1,20}$/;

/**
 * Whether text is one of GitHub's IDs as its tokens hold them, for a repository, its owner or a
 * workflow run: digits, in a string.
 */
export function isGithubId(value: string): boolean {
  return GITHUB_ID.test(value);
}

const COMMIT = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/;

/** Whether text is a commit's SHA-1 or SHA-256, in lowercase hex. */
export function isCommit(value: string): boolean {
  return COMMIT.test(value);
}
