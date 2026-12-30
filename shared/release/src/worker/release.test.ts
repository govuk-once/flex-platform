import {
  COMMIT,
  RELEASE_ID,
  releaseIdAt,
  REQUEST,
  SHA256,
  VERSION,
  VERSION_ID,
} from "@repo/shared-common/testing";
import { assert, describe, expect, it } from "vitest";

import {
  awsError,
  BUCKET,
  CODE_SHA256,
  fakeAws,
  FakeLambda,
  NETWORK,
  TARGET,
  TIME_LEFT,
} from "../../test/helpers.ts";
import {
  FUNCTION_SETTINGS,
  FunctionStateError,
  reasonOf,
  release,
  ReleaseFailure,
} from "./release.ts";

const DESCRIPTION = `bundle ${SHA256} from commit ${COMMIT}`;

async function failure(promise: Promise<unknown>): Promise<ReleaseFailure> {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  assert.instanceOf(error, ReleaseFailure);
  return error;
}

describe("release", () => {
  it("creates the function the first time, publishes it, and points live at it", async () => {
    const lambda = new FakeLambda();
    const { aws, assumed, read, scans, timeLimits } = fakeAws(lambda);

    const released = await release(
      aws,
      BUCKET,
      TARGET,
      {
        ...REQUEST,
        id: RELEASE_ID,
      },
      TIME_LEFT,
    );

    expect(released).toEqual({
      functionVersion: "1",
      created: true,
      moved: true,
    });
    expect(read).toEqual([
      `${BUCKET}/example/bundle/${SHA256}.zip?versionId=${VERSION_ID}`,
    ]);
    // The tag is read on the version that is then read and released. AWS documents no time for
    // a scan, so the wait may take all the release has left, by the release's own clock.
    expect(scans).toEqual([
      {
        object: `${BUCKET}/example/bundle/${SHA256}.zip?versionId=${VERSION_ID}`,
        timeLeft: TIME_LEFT,
      },
    ]);
    expect(assumed).toEqual([TARGET.deployRoleArn]);
    // Every wait shares the release's time.
    expect(timeLimits).toEqual([TIME_LEFT]);
    expect(lambda.calls).toEqual([
      "getAlias",
      "getFunction",
      "createFunction",
      "waitUntilActive",
      "getFunction",
      `publishVersion ${CODE_SHA256} ${DESCRIPTION}`,
      "waitUntilVersionActive 1",
      "getAlias",
      `createAlias live 1 ${RELEASE_ID} ${VERSION}`,
    ]);
  });

  it("sets everything the platform decides, and the bundle by its version", async () => {
    const lambda = new FakeLambda();

    await release(
      fakeAws(lambda).aws,
      BUCKET,
      TARGET,
      {
        ...REQUEST,
        id: RELEASE_ID,
      },
      TIME_LEFT,
    );

    expect(lambda.definition).toEqual({
      name: TARGET.functionName,
      roleArn: TARGET.executionRoleArn,
      ...FUNCTION_SETTINGS,
      subnetIds: NETWORK.subnetIds,
      securityGroupIds: [NETWORK.securityGroupId],
      logGroupName: TARGET.logGroupName,
      variables: { FLEX_ENVIRONMENT: "development" },
      code: {
        bucket: BUCKET,
        key: `example/bundle/${SHA256}.zip`,
        versionId: VERSION_ID,
      },
    });
  });

  it("updates a function that exists, one change at a time, and moves live from where it was read", async () => {
    const lambda = new FakeLambda({
      definition: {
        name: TARGET.functionName,
        roleArn: TARGET.executionRoleArn,
        ...FUNCTION_SETTINGS,
        subnetIds: NETWORK.subnetIds,
        securityGroupIds: [NETWORK.securityGroupId],
        logGroupName: TARGET.logGroupName,
        variables: {},
        code: { bucket: BUCKET, key: "example/bundle/old.zip", versionId: "1" },
      },
      versions: ["1"],
      alias: {
        functionVersion: "1",
        revisionId: "revision-1",
        releaseId: releaseIdAt(-1),
        version: VERSION,
      },
    });

    const released = await release(
      fakeAws(lambda).aws,
      BUCKET,
      TARGET,
      {
        ...REQUEST,
        id: RELEASE_ID,
      },
      TIME_LEFT,
    );

    expect(released).toEqual({
      functionVersion: "2",
      created: false,
      moved: true,
    });
    expect(lambda.calls).toEqual([
      "getAlias",
      "getFunction",
      "waitUntilSettled",
      "updateConfiguration",
      "waitUntilUpdated",
      "updateCode",
      "waitUntilUpdated",
      "getFunction",
      `publishVersion ${CODE_SHA256} ${DESCRIPTION}`,
      "waitUntilVersionActive 2",
      "getAlias",
      `updateAlias live 2 revision-1 ${RELEASE_ID} ${VERSION}`,
    ]);
  });

  it("leaves live where it is when it already points at the version", async () => {
    const lambda = new FakeLambda();
    const { aws } = fakeAws(lambda);
    await release(
      aws,
      BUCKET,
      TARGET,
      { ...REQUEST, id: RELEASE_ID },
      TIME_LEFT,
    );
    // Lambda publishes nothing new for a function that hasn't changed, and answers the version
    // it has.
    lambda.publishVersion = () => Promise.resolve("1");
    lambda.calls.length = 0;

    const released = await release(
      aws,
      BUCKET,
      TARGET,
      {
        ...REQUEST,
        id: RELEASE_ID,
      },
      TIME_LEFT,
    );

    expect(released).toEqual({
      functionVersion: "1",
      created: false,
      moved: false,
    });
    expect(lambda.calls).not.toContainEqual(
      expect.stringMatching(/^(?:create|update)Alias/),
    );
  });

  // Lambda says it is done, so running it again, however it was asked for, changes nothing.
  it("does nothing for a release live already names, not even reading the bundle", async () => {
    const lambda = new FakeLambda({
      versions: ["1", "2"],
      alias: {
        functionVersion: "2",
        revisionId: "revision-1",
        releaseId: RELEASE_ID,
        version: VERSION,
      },
    });
    const { aws, read, scans } = fakeAws(lambda);

    const released = await release(
      aws,
      BUCKET,
      TARGET,
      {
        ...REQUEST,
        id: RELEASE_ID,
      },
      TIME_LEFT,
    );

    expect(released).toEqual({
      functionVersion: "2",
      created: false,
      moved: false,
    });
    expect(read).toEqual([]);
    expect(scans).toEqual([]);
    expect(lambda.calls).toEqual(["getAlias"]);
  });

  // A release run again later, however it was asked for, can't roll a domain back.
  it("changes nothing for a release asked for before the one on live, for good", async () => {
    const lambda = new FakeLambda({
      versions: ["1"],
      alias: {
        functionVersion: "1",
        revisionId: "revision-1",
        releaseId: releaseIdAt(1),
        version: VERSION,
      },
    });

    const error = await failure(
      release(
        fakeAws(lambda).aws,
        BUCKET,
        TARGET,
        {
          ...REQUEST,
          id: RELEASE_ID,
        },
        TIME_LEFT,
      ),
    );

    expect(error).toMatchObject({
      step: "check-order",
      reason: "superseded",
      retry: false,
    });
    expect(lambda.calls).toEqual(["getAlias"]);
  });

  it("changes nothing for a release of an earlier version than live's, for good, though asked for later", async () => {
    const lambda = new FakeLambda({
      versions: ["1"],
      alias: {
        functionVersion: "1",
        revisionId: "revision-1",
        releaseId: releaseIdAt(-1),
        version: "1.10.0",
      },
    });

    const error = await failure(
      release(
        fakeAws(lambda).aws,
        BUCKET,
        TARGET,
        { ...REQUEST, version: "1.9.0", id: RELEASE_ID },
        TIME_LEFT,
      ),
    );

    expect(error).toMatchObject({
      step: "check-order",
      reason: "superseded",
      retry: false,
    });
    expect(lambda.calls).toEqual(["getAlias"]);
  });

  // Once something other than a pipeline release can put an earlier version on live, a release
  // asked for before it mustn't undo it.
  it("changes nothing for a release asked for before the one on live, though of a later version", async () => {
    const lambda = new FakeLambda({
      versions: ["1"],
      alias: {
        functionVersion: "1",
        revisionId: "revision-1",
        releaseId: releaseIdAt(1),
        version: "1.0.0",
      },
    });

    const error = await failure(
      release(
        fakeAws(lambda).aws,
        BUCKET,
        TARGET,
        { ...REQUEST, id: RELEASE_ID },
        TIME_LEFT,
      ),
    );

    expect(error).toMatchObject({ step: "check-order", reason: "superseded" });
  });

  it("releases a later version than live's", async () => {
    const lambda = new FakeLambda({
      versions: ["1"],
      alias: {
        functionVersion: "1",
        revisionId: "revision-1",
        releaseId: releaseIdAt(-1),
        version: "1.4.1",
      },
    });

    const released = await release(
      fakeAws(lambda).aws,
      BUCKET,
      TARGET,
      { ...REQUEST, id: RELEASE_ID },
      TIME_LEFT,
    );

    expect(released.moved).toBe(true);
    expect(lambda.alias).toMatchObject({
      releaseId: RELEASE_ID,
      version: VERSION,
    });
  });

  // The rest of each ID is random, so it says nothing of which was asked for first.
  it("releases one asked for in the same millisecond as the release on live", async () => {
    const lambda = new FakeLambda({
      versions: ["1"],
      alias: {
        functionVersion: "1",
        revisionId: "revision-1",
        releaseId: releaseIdAt(0, 0xff),
        version: VERSION,
      },
    });

    const released = await release(
      fakeAws(lambda).aws,
      BUCKET,
      TARGET,
      { ...REQUEST, id: releaseIdAt(0, 0x01) },
      TIME_LEFT,
    );

    expect(releaseIdAt(0, 0xff) > releaseIdAt(0, 0x01)).toBe(true);
    expect(lambda.alias?.releaseId).toBe(releaseIdAt(0, 0x01));
    expect(released).toMatchObject({ created: true });
  });

  it("leaves live alone when a later version was released while this one ran", async () => {
    const lambda = new FakeLambda();
    const { aws } = fakeAws(lambda);
    const publish = lambda.publishVersion.bind(lambda);
    lambda.publishVersion = async (name, codeSha256, description) => {
      const functionVersion = await publish(name, codeSha256, description);
      lambda.alias = {
        functionVersion: "9",
        revisionId: "revision-9",
        releaseId: releaseIdAt(-1),
        version: "2.0.0",
      };
      return functionVersion;
    };

    const error = await failure(
      release(aws, BUCKET, TARGET, { ...REQUEST, id: RELEASE_ID }, TIME_LEFT),
    );

    expect(error).toMatchObject({ step: "move-alias", reason: "superseded" });
    expect(lambda.alias?.functionVersion).toBe("9");
  });

  it("leaves live alone when a newer release moved it while this one ran", async () => {
    const lambda = new FakeLambda();
    const { aws } = fakeAws(lambda);
    const publish = lambda.publishVersion.bind(lambda);
    lambda.publishVersion = async (name, codeSha256, description) => {
      const version = await publish(name, codeSha256, description);
      lambda.alias = {
        functionVersion: "9",
        revisionId: "revision-9",
        releaseId: releaseIdAt(1),
        version: VERSION,
      };
      return version;
    };

    const error = await failure(
      release(aws, BUCKET, TARGET, { ...REQUEST, id: RELEASE_ID }, TIME_LEFT),
    );

    expect(error).toMatchObject({ step: "move-alias", reason: "superseded" });
    expect(lambda.alias?.functionVersion).toBe("9");
  });

  it("records a newer release on live without moving it when the version is the same", async () => {
    const lambda = new FakeLambda();
    const { aws } = fakeAws(lambda);
    await release(
      aws,
      BUCKET,
      TARGET,
      { ...REQUEST, id: RELEASE_ID },
      TIME_LEFT,
    );
    lambda.publishVersion = () => Promise.resolve("1");

    const released = await release(
      aws,
      BUCKET,
      TARGET,
      {
        ...REQUEST,
        id: releaseIdAt(1),
      },
      TIME_LEFT,
    );

    expect(released).toEqual({
      functionVersion: "1",
      created: false,
      moved: false,
    });
    expect(lambda.alias).toEqual({
      functionVersion: "1",
      revisionId: "revision-2",
      releaseId: releaseIdAt(1),
      version: VERSION,
    });
  });

  it("moves an alias no release recorded itself on", async () => {
    const lambda = new FakeLambda({
      versions: ["1"],
      alias: {
        functionVersion: "1",
        revisionId: "revision-1",
        releaseId: undefined,
        version: undefined,
      },
    });
    lambda.definition = undefined;

    const released = await release(
      fakeAws(lambda).aws,
      BUCKET,
      TARGET,
      {
        ...REQUEST,
        id: RELEASE_ID,
      },
      TIME_LEFT,
    );

    expect(released.moved).toBe(true);
    expect(lambda.alias?.releaseId).toBe(RELEASE_ID);
  });

  it("describes a version by its bundle alone when the run named no commit", async () => {
    const lambda = new FakeLambda();
    const request = { ...REQUEST, commit: undefined };

    await release(
      fakeAws(lambda).aws,
      BUCKET,
      TARGET,
      {
        ...request,
        id: RELEASE_ID,
      },
      TIME_LEFT,
    );

    expect(lambda.calls).toContain(
      `publishVersion ${CODE_SHA256} bundle ${SHA256}`,
    );
  });

  it("says what GuardDuty tagged a clean bundle, and carries on", async () => {
    const told: string[] = [];

    await release(
      fakeAws(new FakeLambda()).aws,
      BUCKET,
      TARGET,
      { ...REQUEST, id: RELEASE_ID },
      TIME_LEFT,
      { scanned: (status) => told.push(status) },
    );

    expect(told).toEqual(["NO_THREATS_FOUND"]);
  });

  // The clock itself, not a reading of it: the wait reads it each time, so the time its own
  // reads take is counted.
  it("holds the wait for the tag to the release's own clock, as every wait is", async () => {
    const { aws, scans, timeLimits } = fakeAws(new FakeLambda());
    const timeLeft = () => 870_000;

    await release(
      aws,
      BUCKET,
      TARGET,
      { ...REQUEST, id: RELEASE_ID },
      timeLeft,
    );

    expect(scans.map((scan) => scan.timeLeft)).toEqual([timeLeft]);
    expect(timeLimits).toEqual([timeLeft]);
  });

  // So whoever waits on the release can see where it is.
  it("says each step as it starts, in order, and waits to be heard", async () => {
    const lambda = new FakeLambda();
    const began: string[] = [];

    await release(
      fakeAws(lambda).aws,
      BUCKET,
      TARGET,
      { ...REQUEST, id: RELEASE_ID },
      TIME_LEFT,
      {
        began: async (step) => {
          await Promise.resolve();
          began.push(`${step} after ${String(lambda.calls.length)} calls`);
        },
      },
    );

    expect(began).toEqual([
      "check-order after 0 calls",
      "check-scan after 1 calls",
      "check-bundle after 1 calls",
      "read-network after 1 calls",
      "read-function after 1 calls",
      "create-function after 2 calls",
      "check-code after 4 calls",
      "publish-version after 5 calls",
      "move-alias after 7 calls",
    ]);
  });

  it("says the last step it started, for a release that stops there", async () => {
    const began: string[] = [];

    await failure(
      release(
        fakeAws(new FakeLambda(), { tag: null }).aws,
        BUCKET,
        TARGET,
        { ...REQUEST, id: RELEASE_ID },
        TIME_LEFT,
        { began: (step) => Promise.resolve(void began.push(step)) },
      ),
    );

    expect(began).toEqual(["check-order", "check-scan"]);
  });

  // The scan may only be slow, so the queue tries the release again.
  it("fails a release whose bundle has no tag by the end of the wait, to be tried again, reading nothing of it", async () => {
    const lambda = new FakeLambda();
    const { aws, read } = fakeAws(lambda, { tag: null });
    const told: string[] = [];

    const error = await failure(
      release(aws, BUCKET, TARGET, { ...REQUEST, id: RELEASE_ID }, TIME_LEFT, {
        scanned: (status) => told.push(status),
      }),
    );

    expect(error).toMatchObject({
      step: "check-scan",
      reason: "scan-pending",
      retry: true,
    });
    expect(told).toEqual([]);
    expect(read).toEqual([]);
    expect(lambda.calls).toEqual(["getAlias"]);
  });

  // A tag is never replaced, so another attempt would read the same.
  it.each([
    ["THREATS_FOUND", "threats-found"],
    ["UNSUPPORTED", "scan-unsupported"],
    ["ACCESS_DENIED", "scan-access-denied"],
    ["FAILED", "scan-failed"],
  ])(
    "refuses a bundle GuardDuty tagged %s, for good, saying so and reading nothing of it",
    async (tag, reason) => {
      const lambda = new FakeLambda();
      const { aws, read } = fakeAws(lambda, { tag });
      const told: string[] = [];

      const error = await failure(
        release(
          aws,
          BUCKET,
          TARGET,
          { ...REQUEST, id: RELEASE_ID },
          TIME_LEFT,
          { scanned: (status) => told.push(status) },
        ),
      );

      expect(error).toMatchObject({ step: "check-scan", reason, retry: false });
      expect(told).toEqual([tag]);
      expect(read).toEqual([]);
      expect(lambda.calls).toEqual(["getAlias"]);
    },
  );

  it.each(["no_threats_found", "CLEAN", ""])(
    "refuses a bundle tagged %j, a value GuardDuty doesn't give, for good, and says nothing of it",
    async (tag) => {
      const lambda = new FakeLambda();
      const { aws, read } = fakeAws(lambda, { tag });
      const told: string[] = [];

      const error = await failure(
        release(
          aws,
          BUCKET,
          TARGET,
          { ...REQUEST, id: RELEASE_ID },
          TIME_LEFT,
          { scanned: (status) => told.push(status) },
        ),
      );

      expect(error).toMatchObject({
        step: "check-scan",
        reason: "scan-unknown",
        retry: false,
      });
      expect(told).toEqual([]);
      expect(read).toEqual([]);
      expect(lambda.calls).toEqual(["getAlias"]);
    },
  );

  it("fails a release whose bundle's tags can't be read, with AWS's code, to be tried again", async () => {
    const { aws, read } = fakeAws(new FakeLambda(), {
      failScan: awsError("AccessDenied"),
    });

    const error = await failure(
      release(aws, BUCKET, TARGET, { ...REQUEST, id: RELEASE_ID }, TIME_LEFT),
    );

    expect(error).toMatchObject({
      step: "check-scan",
      reason: "AccessDenied",
      retry: true,
    });
    expect(read).toEqual([]);
  });

  it("refuses a bundle whose bytes aren't what its key says, before it changes anything in Lambda, for good", async () => {
    const lambda = new FakeLambda();
    const { aws, assumed } = fakeAws(lambda, { held: "0".repeat(64) });

    const error = await failure(
      release(aws, BUCKET, TARGET, { ...REQUEST, id: RELEASE_ID }, TIME_LEFT),
    );

    expect(error).toMatchObject({
      step: "check-bundle",
      reason: "bundle-hash",
      retry: false,
    });
    expect(assumed).toEqual([TARGET.deployRoleArn]);
    expect(lambda.calls).toEqual(["getAlias"]);
  });

  it("publishes nothing when Lambda loaded other code than the bundle, for good", async () => {
    const lambda = new FakeLambda({}, "b3RoZXIgY29kZQ==");

    const error = await failure(
      release(
        fakeAws(lambda).aws,
        BUCKET,
        TARGET,
        {
          ...REQUEST,
          id: RELEASE_ID,
        },
        TIME_LEFT,
      ),
    );

    expect(error).toMatchObject({
      step: "check-code",
      reason: "code-hash",
      retry: false,
    });
    expect(lambda.calls.filter((call) => call === "updateCode")).toHaveLength(
      1,
    );
    expect(lambda.versions).toEqual([]);
    expect(lambda.alias).toBeUndefined();
  });

  // As another release of the function does, when something other than the queue runs it.
  it("loads the bundle once more when the code was replaced since, and releases it", async () => {
    const lambda = new FakeLambda();
    const { aws } = fakeAws(lambda);
    const began: string[] = [];

    const released = await release(
      aws,
      BUCKET,
      TARGET,
      { ...REQUEST, id: RELEASE_ID },
      TIME_LEFT,
      {
        began: (step) => {
          if (step === "check-code" && !began.includes("check-code")) {
            lambda.codeSha256 = "b3RoZXIgY29kZQ==";
          }
          began.push(step);
          return Promise.resolve();
        },
      },
    );

    expect(released).toEqual({
      functionVersion: "1",
      created: true,
      moved: true,
    });
    expect(began.slice(-6)).toEqual([
      "create-function",
      "check-code",
      "update-code",
      "check-code",
      "publish-version",
      "move-alias",
    ]);
    expect(lambda.calls.slice(4, 9)).toEqual([
      "getFunction",
      "waitUntilSettled",
      "updateCode",
      "waitUntilUpdated",
      "getFunction",
    ]);
  });

  it("names the step that failed and AWS's code for why, to try again", async () => {
    const lambda = new FakeLambda();
    lambda.failures.set(
      "createFunction",
      awsError("AccessDeniedException", "SYNTHETIC arn:aws:iam::1:role/x"),
    );

    const error = await failure(
      release(
        fakeAws(lambda).aws,
        BUCKET,
        TARGET,
        {
          ...REQUEST,
          id: RELEASE_ID,
        },
        TIME_LEFT,
      ),
    );

    expect(error).toMatchObject({
      step: "create-function",
      reason: "AccessDeniedException",
      retry: true,
    });
    expect(error.message).not.toContain("SYNTHETIC");
  });

  it("changes nothing in Lambda when the network can't be read", async () => {
    const lambda = new FakeLambda();
    const { aws } = fakeAws(lambda, {
      failNetwork: awsError("ParameterNotFound"),
    });

    const error = await failure(
      release(aws, BUCKET, TARGET, { ...REQUEST, id: RELEASE_ID }, TIME_LEFT),
    );

    expect(error).toMatchObject({
      step: "read-network",
      reason: "ParameterNotFound",
    });
    expect(lambda.calls).toEqual(["getAlias"]);
  });

  it("names Lambda's code for a function that won't become ready", async () => {
    const lambda = new FakeLambda();
    lambda.failures.set(
      "waitUntilActive",
      new FunctionStateError("SubnetOutOfIPAddresses"),
    );

    const error = await failure(
      release(
        fakeAws(lambda).aws,
        BUCKET,
        TARGET,
        {
          ...REQUEST,
          id: RELEASE_ID,
        },
        TIME_LEFT,
      ),
    );

    expect(error).toMatchObject({
      step: "create-function",
      reason: "SubnetOutOfIPAddresses",
    });
  });
});

describe("reasonOf", () => {
  it.each<[string, unknown, string]>([
    [
      "an AWS error's code",
      awsError("ResourceConflictException"),
      "ResourceConflictException",
    ],
    [
      "Lambda's code for a function's state",
      new FunctionStateError("InvalidSubnet"),
      "InvalidSubnet",
    ],
    [
      "a state code that isn't a code",
      new FunctionStateError("not a code"),
      "function-state",
    ],
    [
      "an error without AWS's metadata",
      new TypeError("SYNTHETIC"),
      "unexpected",
    ],
    [
      "an AWS error whose name isn't a code",
      awsError("Access denied: SYNTHETIC"),
      "unexpected",
    ],
    ["something that isn't an error", "SYNTHETIC", "unexpected"],
  ])("gives %s", (_, error, reason) => {
    expect(reasonOf(error)).toBe(reason);
  });
});
