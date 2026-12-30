import type { ReleaseKey } from "@repo/shared-common/release-request";
import type {
  ReleaseOutcome,
  ReleaseRecord,
  ReleaseStatus,
  ReleaseTable,
} from "@repo/shared-common/release-table";
import { queuedRecord, SHA256 } from "@repo/shared-common/testing";

import type {
  AliasState,
  DeployAccess,
  FunctionApi,
  FunctionDefinition,
  Network,
  ReleaseAws,
  TimeLeft,
} from "../src/worker/release.ts";
import type { ReleaseConfig, ReleaseTarget } from "../src/worker/types.ts";

export const BUCKET = "shared-domain-code-000000000000";

export const BUCKET_OWNER = "000000000000";

/** The same hash as Lambda gives it. */
export const CODE_SHA256 = Buffer.from(SHA256, "hex").toString("base64");

export const TARGET: ReleaseTarget = {
  environment: "development",
  domain: "example",
  deployRoleArn:
    "arn:aws:iam::200000000001:role/domain-development-example-deploy",
  functionName: "domain-development-example",
  executionRoleArn:
    "arn:aws:iam::200000000001:role/domain-development-example-execution",
  logGroupName: "/flex/domain/development/example/function",
  subnetIdsParameter: "/flex/network/development/isolated-subnet-ids",
  securityGroupIdParameter: "/flex/network/development/security-group/domain",
};

export const CONFIG: ReleaseConfig = {
  bucket: BUCKET,
  bucketOwner: BUCKET_OWNER,
  region: "eu-west-2",
  table: "shared-releases",
  targets: [TARGET],
};

export const NETWORK: Network = {
  subnetIds: ["subnet-0a", "subnet-0b"],
  securityGroupId: "sg-0c",
};

/** A domain account's Lambda, in memory, recording each call. */
export class FakeLambda implements FunctionApi {
  readonly calls: string[] = [];
  definition: FunctionDefinition | undefined;
  codeSha256: string;
  versions: string[] = [];
  alias: AliasState | undefined;
  /** Makes the named call throw this. */
  failures = new Map<string, unknown>();

  constructor(
    existing: {
      definition?: FunctionDefinition;
      versions?: string[];
      alias?: AliasState;
    } = {},
    /** The hash Lambda gives the code it loaded, which is the bundle's unless a test says. */
    readonly loads: string = CODE_SHA256,
  ) {
    this.definition = existing.definition;
    this.codeSha256 = existing.definition === undefined ? "" : CODE_SHA256;
    this.versions = existing.versions ?? [];
    this.alias = existing.alias;
  }

  private call(name: string): void {
    this.calls.push(name);
    if (this.failures.has(name)) throw this.failures.get(name);
  }

  getFunction(): Promise<{ codeSha256: string } | undefined> {
    this.call("getFunction");
    return Promise.resolve(
      this.definition === undefined
        ? undefined
        : { codeSha256: this.codeSha256 },
    );
  }

  createFunction(definition: FunctionDefinition): Promise<void> {
    this.call("createFunction");
    this.definition = definition;
    this.codeSha256 = this.loads;
    return Promise.resolve();
  }

  updateConfiguration(definition: FunctionDefinition): Promise<void> {
    this.call("updateConfiguration");
    this.definition = definition;
    return Promise.resolve();
  }

  updateCode(definition: FunctionDefinition): Promise<void> {
    this.call("updateCode");
    this.definition = definition;
    this.codeSha256 = this.loads;
    return Promise.resolve();
  }

  waitUntilActive(): Promise<void> {
    this.call("waitUntilActive");
    return Promise.resolve();
  }

  waitUntilSettled(): Promise<void> {
    this.call("waitUntilSettled");
    return Promise.resolve();
  }

  waitUntilUpdated(): Promise<void> {
    this.call("waitUntilUpdated");
    return Promise.resolve();
  }

  publishVersion(
    _name: string,
    codeSha256: string,
    description: string,
  ): Promise<string> {
    this.call(`publishVersion ${codeSha256} ${description}`);
    const version = String(this.versions.length + 1);
    this.versions.push(version);
    return Promise.resolve(version);
  }

  waitUntilVersionActive(
    _name: string,
    functionVersion: string,
  ): Promise<void> {
    this.call(`waitUntilVersionActive ${functionVersion}`);
    return Promise.resolve();
  }

  getAlias(): Promise<AliasState | undefined> {
    this.call("getAlias");
    return Promise.resolve(this.alias);
  }

  createAlias(
    _name: string,
    alias: string,
    functionVersion: string,
    releaseId: string,
    version: string,
  ): Promise<void> {
    this.call(
      `createAlias ${alias} ${functionVersion} ${releaseId} ${version}`,
    );
    this.alias = {
      functionVersion,
      revisionId: "revision-1",
      releaseId,
      version,
    };
    return Promise.resolve();
  }

  updateAlias(
    _name: string,
    alias: string,
    functionVersion: string,
    revisionId: string,
    releaseId: string,
    version: string,
  ): Promise<void> {
    this.call(
      `updateAlias ${alias} ${functionVersion} ${revisionId} ${releaseId} ${version}`,
    );
    this.alias = {
      functionVersion,
      revisionId: "revision-2",
      releaseId,
      version,
    };
    return Promise.resolve();
  }
}

/**
 * AWS, as the worker sees it: the bucket holds a bundle with `held` for its hash, which GuardDuty
 * tagged `tag`, clean unless a test says. `null` is a bundle with no tag yet.
 */
export function fakeAws(
  lambda: FakeLambda,
  options: {
    held?: string;
    tag?: string | null;
    failScan?: Error;
    network?: Network;
    failNetwork?: Error;
  } = {},
) {
  const assumed: string[] = [];
  const read: string[] = [];
  /** Each wait for the tag: the object version, and the time the wait was held to. */
  const scans: { object: string; timeLeft: TimeLeft }[] = [];
  const timeLimits: TimeLeft[] = [];
  const aws: ReleaseAws = {
    scanTag: (bucket, key, versionId, timeLeft) => {
      scans.push({
        object: `${bucket}/${key}?versionId=${versionId}`,
        timeLeft,
      });
      if (options.failScan !== undefined) {
        return Promise.reject(options.failScan);
      }
      return Promise.resolve(
        options.tag === null ? undefined : (options.tag ?? "NO_THREATS_FOUND"),
      );
    },
    bundleSha256: (bucket, key, versionId) => {
      read.push(`${bucket}/${key}?versionId=${versionId}`);
      return Promise.resolve(options.held ?? SHA256);
    },
    deployAs: (roleArn, timeLeft): DeployAccess => {
      assumed.push(roleArn);
      timeLimits.push(timeLeft);
      return {
        readNetwork: () =>
          options.failNetwork === undefined
            ? Promise.resolve(options.network ?? NETWORK)
            : Promise.reject(options.failNetwork),
        lambda,
      };
    },
  };
  return { aws, assumed, read, scans, timeLimits };
}

/** A release's time to wait for Lambda, which the fakes never use up. */
export const TIME_LEFT: TimeLeft = () => 10 * 60 * 1000;

/** An error as the AWS SDK throws one: its name is AWS's code for it. */
export function awsError(name: string, message = "SYNTHETIC message"): Error {
  const error = new Error(message);
  error.name = name;
  Object.assign(error, { $metadata: { httpStatusCode: 400 } });
  return error;
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

/** The release table, in memory, with the conditions DynamoDB checks. */
export class FakeTable implements ReleaseTable {
  readonly records = new Map<string, ReleaseRecord>();
  /** Each change made, by name. */
  readonly calls: string[] = [];
  /** Makes the named call throw this. */
  failures = new Map<string, unknown>();

  constructor(...records: ReleaseRecord[]) {
    for (const record of records) this.records.set(this.keyOf(record), record);
  }

  private keyOf(key: ReleaseKey): string {
    return `${key.environment}/${key.domain}/${key.id}`;
  }

  private call(name: string): void {
    if (this.failures.has(name)) throw this.failures.get(name);
  }

  /** The record of the release in these tests. */
  get record(): ReleaseRecord | undefined {
    return this.records.get(this.keyOf(queuedRecord()));
  }

  create(): Promise<void> {
    throw new Error("The worker never records a release");
  }

  get(key: ReleaseKey): Promise<ReleaseRecord | undefined> {
    this.call("get");
    return Promise.resolve(this.records.get(this.keyOf(key)));
  }

  claim(key: ReleaseKey, now: number): Promise<boolean> {
    this.call("claim");
    const record = this.records.get(this.keyOf(key));
    if (
      record === undefined ||
      !["queued", "releasing", "failed", "abandoned"].includes(record.status)
    ) {
      return Promise.resolve(false);
    }
    const next: Mutable<ReleaseRecord> = {
      ...record,
      status: "releasing",
      updatedAt: now,
      attempts: record.attempts + 1,
    };
    delete next.step;
    delete next.reason;
    this.records.set(this.keyOf(key), next);
    return Promise.resolve(true);
  }

  /** Each step an attempt said it was on, in order. */
  readonly steps: string[] = [];

  progress(key: ReleaseKey, step: string, now: number): Promise<boolean> {
    this.call("progress");
    const record = this.records.get(this.keyOf(key));
    if (record?.status !== "releasing") return Promise.resolve(false);
    this.steps.push(step);
    this.records.set(this.keyOf(key), { ...record, step, updatedAt: now });
    return Promise.resolve(true);
  }

  abandon(key: ReleaseKey, now: number): Promise<boolean> {
    this.call("abandon");
    const record = this.records.get(this.keyOf(key));
    if (
      record === undefined ||
      !["queued", "releasing", "failed"].includes(record.status)
    ) {
      return Promise.resolve(false);
    }
    this.calls.push("abandon");
    this.records.set(this.keyOf(key), {
      ...record,
      status: "abandoned",
      updatedAt: now,
    });
    return Promise.resolve(true);
  }

  finish(
    key: ReleaseKey,
    outcome: ReleaseOutcome,
    now: number,
    from: ReleaseStatus,
  ): Promise<void> {
    this.call("finish");
    const record = this.records.get(this.keyOf(key));
    const recorded =
      outcome.status === "released"
        ? record !== undefined && record.status !== "released"
        : record?.status === from;
    if (record === undefined || !recorded) {
      throw new Error("The condition failed");
    }
    // A release that succeeded stopped nowhere.
    const kept: Mutable<ReleaseRecord> = { ...record };
    if (outcome.status === "released") {
      delete kept.step;
      delete kept.reason;
    }
    this.records.set(this.keyOf(key), {
      ...kept,
      updatedAt: now,
      ...(outcome.status === "released"
        ? outcome
        : {
            status: outcome.status,
            reason: outcome.reason,
            ...(outcome.step !== undefined && { step: outcome.step }),
          }),
    });
    return Promise.resolve();
  }
}
