// What the release workers are built with, for the infrastructure that deploys them. The build is
// `./build`.
export type { DeadLetterConfig } from "./dead-letter/types.ts";
export {
  RELEASE_TIMEOUT_SECONDS,
  type ReleaseConfig,
  type ReleaseTarget,
} from "./worker/types.ts";
