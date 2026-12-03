import { createServer, type IncomingMessage, type Server } from "node:http";

import {
  type CloudFrontClient,
  CreateInvalidationCommand,
} from "@aws-sdk/client-cloudfront";
import { GetParameterCommand, type SSMClient } from "@aws-sdk/client-ssm";
import {
  afterEach,
  assert,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { awsPorts, invalidateKeySet, readDistributionId } from "./aws.ts";

const PARAMETER = "/flex/cross-region/frontdoor/distribution-id";
const DISTRIBUTION = "E1EXAMPLE";

class AwsError extends Error {
  constructor(name: string) {
    super(name);
    this.name = name;
  }
}

describe("readDistributionId", () => {
  const reading = (answer: () => Promise<object>) => {
    const commands: unknown[] = [];
    const ssm = {
      send: (command: unknown) => {
        commands.push(command);
        return answer();
      },
    } as unknown as Pick<SSMClient, "send">;
    return { read: readDistributionId(ssm, PARAMETER), commands };
  };

  it("reads the parameter it is built with", async () => {
    const { read, commands } = reading(() =>
      Promise.resolve({ Parameter: { Value: DISTRIBUTION } }),
    );

    expect(await read()).toBe(DISTRIBUTION);
    expect(commands).toHaveLength(1);
    const [command] = commands;
    assert.instanceOf(command, GetParameterCommand);
    expect(command.input).toEqual({ Name: PARAMETER });
  });

  it("gives nothing for a parameter that isn't there", async () => {
    const { read } = reading(() =>
      Promise.reject(new AwsError("ParameterNotFound")),
    );

    expect(await read()).toBeUndefined();
  });

  it("fails for any other error", async () => {
    const { read } = reading(() =>
      Promise.reject(new AwsError("AccessDeniedException")),
    );

    await expect(read()).rejects.toMatchObject({
      name: "AccessDeniedException",
    });
  });

  it.each([{}, { Parameter: {} }, { Parameter: { Value: "" } }])(
    "fails for an answer that holds no ID: %j",
    async (answer) => {
      const { read } = reading(() => Promise.resolve(answer));

      await expect(read()).rejects.toThrow(
        `The parameter ${PARAMETER} holds no distribution ID`,
      );
    },
  );
});

describe("invalidateKeySet", () => {
  const invalidating = (answer: object) => {
    const commands: unknown[] = [];
    const cloudfront = {
      send: (command: unknown) => {
        commands.push(command);
        return Promise.resolve(answer);
      },
    } as unknown as Pick<CloudFrontClient, "send">;
    return { invalidate: invalidateKeySet(cloudfront), commands };
  };

  it("invalidates the key set's path alone, and gives the invalidation's ID", async () => {
    const { invalidate, commands } = invalidating({
      Invalidation: { Id: "I1EXAMPLE" },
    });

    expect(await invalidate(DISTRIBUTION, "reference")).toBe("I1EXAMPLE");
    expect(commands).toHaveLength(1);
    const [command] = commands;
    assert.instanceOf(command, CreateInvalidationCommand);
    expect(command.input).toEqual({
      DistributionId: DISTRIBUTION,
      InvalidationBatch: {
        CallerReference: "reference",
        Paths: { Quantity: 1, Items: ["/.well-known/jwks.json"] },
      },
    });
  });

  it("fails for an answer with no invalidation", async () => {
    const { invalidate } = invalidating({});

    await expect(invalidate(DISTRIBUTION, "reference")).rejects.toThrow(
      "CloudFront answered with no invalidation",
    );
  });
});

interface Call {
  readonly method: string;
  readonly path: string;
  readonly target: string;
  readonly region: string;
  readonly body: string;
}

// A stand-in for both services: it records each call with the region it was signed for, and
// answers SSM, which names its action in a header, and CloudFront, which doesn't, as each says.
let server: Server;
let calls: Call[];
let ssmAnswer: { status: number; body: object };
let cloudfrontAnswer: { status: number; body: string };

function read(request: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let body = "";
    request.on("data", (chunk: Buffer) => (body += chunk.toString()));
    request.on("end", () => resolve(body));
  });
}

const INVALIDATION = `<?xml version="1.0"?>
<Invalidation xmlns="http://cloudfront.amazonaws.com/doc/2020-05-31/">
  <Id>I1EXAMPLE</Id>
  <Status>InProgress</Status>
  <CreateTime>2026-11-06T12:00:00Z</CreateTime>
  <InvalidationBatch>
    <Paths><Quantity>1</Quantity><Items><Path>/.well-known/jwks.json</Path></Items></Paths>
    <CallerReference>reference</CallerReference>
  </InvalidationBatch>
</Invalidation>`;

beforeEach(async () => {
  calls = [];
  ssmAnswer = { status: 200, body: { Parameter: { Value: DISTRIBUTION } } };
  cloudfrontAnswer = { status: 201, body: INVALIDATION };
  server = createServer((request, response) => {
    void read(request).then((body) => {
      const [, region = ""] =
        /Credential=[^/]+\/\d+\/([^/]+)\//.exec(
          request.headers.authorization ?? "",
        ) ?? [];
      const target = String(request.headers["x-amz-target"] ?? "");
      calls.push({
        method: request.method ?? "",
        path: request.url ?? "",
        target,
        region,
        body,
      });
      if (target === "") {
        response.statusCode = cloudfrontAnswer.status;
        response.setHeader("content-type", "text/xml");
        response.end(cloudfrontAnswer.body);
      } else {
        response.statusCode = ssmAnswer.status;
        response.setHeader("content-type", "application/x-amz-json-1.1");
        response.end(JSON.stringify(ssmAnswer.body));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  // A string only for a pipe or socket path, and null before it listens.
  assert(typeof address === "object" && address !== null);
  vi.stubEnv("AWS_ENDPOINT_URL", `http://127.0.0.1:${String(address.port)}`);
  vi.stubEnv("AWS_ACCESS_KEY_ID", "SYNTHETIC_JWKS_INVALIDATION");
  vi.stubEnv("AWS_SECRET_ACCESS_KEY", "SYNTHETIC_SECRET");
  vi.stubEnv("AWS_SESSION_TOKEN", "SYNTHETIC_TOKEN");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await new Promise((resolve) => server.close(resolve));
});

describe("awsPorts", () => {
  const ports = () =>
    awsPorts({ distributionIdParameter: PARAMETER }, "eu-west-2");

  it("reads the parameter in the region it is given", async () => {
    expect(await ports().distributionId()).toBe(DISTRIBUTION);
    expect(calls).toMatchObject([
      { target: "AmazonSSM.GetParameter", region: "eu-west-2" },
    ]);
    expect(JSON.parse(calls[0]?.body ?? "")).toEqual({ Name: PARAMETER });
  });

  it("reads SSM's answer for a parameter that isn't there as no distribution", async () => {
    ssmAnswer = {
      status: 400,
      body: { __type: "ParameterNotFound", message: "not found" },
    };

    expect(await ports().distributionId()).toBeUndefined();
    expect(calls).toHaveLength(1);
  });

  it("invalidates on the distribution, signed for CloudFront's one region", async () => {
    expect(await ports().invalidate(DISTRIBUTION, "reference")).toBe(
      "I1EXAMPLE",
    );
    expect(calls).toMatchObject([
      {
        method: "POST",
        path: `/2020-05-31/distribution/${DISTRIBUTION}/invalidation`,
        region: "us-east-1",
      },
    ]);
    expect(calls[0]?.body).toContain("<Path>/.well-known/jwks.json</Path>");
    expect(calls[0]?.body).toContain(
      "<CallerReference>reference</CallerReference>",
    );
  });

  it("fails an invalidation CloudFront refuses, by AWS's name for it", async () => {
    cloudfrontAnswer = {
      status: 403,
      body: `<?xml version="1.0"?>
<ErrorResponse xmlns="http://cloudfront.amazonaws.com/doc/2020-05-31/">
  <Error><Type>Sender</Type><Code>AccessDenied</Code><Message>not authorized</Message></Error>
  <RequestId>SYNTHETIC</RequestId>
</ErrorResponse>`,
    };

    await expect(
      ports().invalidate(DISTRIBUTION, "reference"),
    ).rejects.toMatchObject({ name: "AccessDenied" });
    expect(calls).toHaveLength(1);
  });
});
