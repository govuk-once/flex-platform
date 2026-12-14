import { isPlatformName } from "@repo/cloudfront-js-utils/is-platform-name";
import { buildLambdaFunction } from "@repo/lambda-function/build";

import type { CiConfig, CiTesting } from "../function/types.ts";

const ENTRY = new URL("../function/entry.ts", import.meta.url).pathname;

export { HANDLER } from "@repo/lambda-function/build";

// Synchronous, because CDK builds constructs synchronously. Returns the code of `index.js`, with
// every dependency bundled and the config baked in.
export function buildCiFunction(config: CiConfig): string {
  checkConfig(config);
  return buildLambdaFunction({ entry: ENTRY, define: { CI_CONFIG: config } });
}

const HTTPS_URL = /^https:\/\/[a-z0-9.-]+(?::\d{1,5})?(?:\/[A-Za-z0-9._/-]*)?$/;

// A bucket's name, as it sits in an upload's address. No dots: S3's certificate covers one label.
const BUCKET = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;

const REGION = /^[a-z]{2}(?:-[a-z]+)+-\d$/;

// What DynamoDB takes as a table's name.
const TABLE_NAME = /^[A-Za-z0-9_.-]{3,255}$/;

// GitHub's IDs, as its tokens hold them: digits, in a string.
const ID = /^\d{1,20}$/;

const FRONTDOOR = /^https:\/\/[a-z0-9.-]+$/;

// As Cognito makes them: the pool's region, then its own part.
const USER_POOL_ID = /^[a-z0-9-]+_[A-Za-z0-9]+$/;

const CLIENT_ID = /^[a-z0-9]{1,128}$/;

// Who may release what comes from config, so a bad entry fails the build rather than a request,
// or worse, allows one.
function checkConfig(config: CiConfig): void {
  for (const [name, value] of [
    ["issuer", config.issuer],
    ["keys address", config.keysUri],
    ["audience", config.audience],
  ] as const) {
    if (!HTTPS_URL.test(value)) {
      throw new Error(
        `The pipeline API's ${name}, ${JSON.stringify(value)}, is not an https address`,
      );
    }
  }

  const { bucket, region } = config.uploads;
  if (!BUCKET.test(bucket) || !REGION.test(region)) {
    throw new Error(
      `The pipeline API's bucket, ${JSON.stringify(bucket)} in ${JSON.stringify(region)}, is not a bucket's name and a region`,
    );
  }

  if (!TABLE_NAME.test(config.uploads.table)) {
    throw new Error(
      `The pipeline API's artefacts table, ${JSON.stringify(config.uploads.table)}, is not a table's name`,
    );
  }
  if (!TABLE_NAME.test(config.releases.table)) {
    throw new Error(
      `The pipeline API's release table, ${JSON.stringify(config.releases.table)}, is not a table's name`,
    );
  }
  if (!queueUrlIn(config.releases.queueUrl, region)) {
    throw new Error(
      `The pipeline API's release queue, ${JSON.stringify(config.releases.queueUrl)}, is not a FIFO queue's address in ${region}`,
    );
  }

  checkNames(
    "environment",
    config.environments.map(({ name }) => name),
  );
  checkNames(
    "domain",
    config.domains.map(({ name }) => name),
  );
  for (const environment of config.environments) {
    checkNames(`domain of ${environment.name}`, environment.domains);
  }
  for (const environment of config.environments) {
    if (environment.testing !== null) {
      checkTesting(environment.name, environment.testing, region);
    }
  }
  for (const domain of config.domains) {
    if (!ID.test(domain.repositoryId) || !ID.test(domain.ownerId)) {
      throw new Error(
        `The repository of the domain ${domain.name} must be given by GitHub's IDs for it and its owner, in digits`,
      );
    }
  }
}

// The Frontdoor's address is where a pipeline's tests send its test users' tokens, so it is an
// origin alone. The pool is in the function's own region, where its client is made.
function checkTesting(
  environment: string,
  testing: CiTesting,
  region: string,
): void {
  if (!FRONTDOOR.test(testing.frontdoor)) {
    throw new Error(
      `The Frontdoor of ${environment}, ${JSON.stringify(testing.frontdoor)}, is not an https origin`,
    );
  }
  if (
    !USER_POOL_ID.test(testing.userPoolId) ||
    !testing.userPoolId.startsWith(`${region}_`) ||
    !CLIENT_ID.test(testing.clientId)
  ) {
    throw new Error(
      `The test user pool of ${environment}, ${JSON.stringify(testing.userPoolId)} with the client ${JSON.stringify(testing.clientId)}, is not a pool in ${region} and its client`,
    );
  }
}

// A FIFO queue's address, as SQS gives it: its region, its account and its name.
function queueUrlIn(queueUrl: string, region: string): boolean {
  const match =
    /^https:\/\/sqs\.([a-z0-9-]+)\.amazonaws\.com\/\d{12}\/[A-Za-z0-9_-]{1,75}\.fifo$/.exec(
      queueUrl,
    );
  return match?.[1] === region;
}

// Each a name a path segment can hold, once: a second entry under a name would be ignored.
function checkNames(kind: string, names: readonly string[]): void {
  const seen = new Set<string>();
  for (const name of names) {
    if (!isPlatformName(name)) {
      throw new Error(
        `The ${kind} ${JSON.stringify(name)} is not a name the pipeline API's paths can hold`,
      );
    }
    if (seen.has(name)) {
      throw new Error(`The ${kind} ${name} is listed twice`);
    }
    seen.add(name);
  }
}
