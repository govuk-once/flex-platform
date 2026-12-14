// What the shared account's tests share: the release they are about, and a stub of an AWS client.
export {
  COMMIT,
  messageFor,
  queuedRecord,
  RELEASE_ID,
  releaseIdAt,
  REQUEST,
  REQUESTED_AT,
  SHA256,
  VERSION,
  VERSION_ID,
} from "./release-fixtures.ts";
export { type Answer, answering, type Sent } from "./stub-aws.ts";
