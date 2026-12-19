import { mockGatewaysHeader } from "@repo/platform-contract/mock-answers";
import type { MockInstance } from "vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  fakeFetcher,
  ISSUER,
  ISSUER_KEY,
  ISSUERS,
  jwks,
  jwksUri,
  KID,
  NOW,
  originRequestEvent,
  OTHER_KEY,
  REQUEST_ID,
  token,
  TRACE_ID,
} from "../../test/helpers.ts";
import {
  type FakeSealingAws,
  fakeSealingAws,
  seal,
  SEALING_TABLE,
  sealingKey,
  withHeader,
  withPart,
} from "../../test/sealing.ts";
import type { SignCallerToken } from "./caller-token.ts";
import { createOriginRequestHandler } from "./origin-request.ts";
import { createRequestSigner, type SignRequest } from "./sign.ts";
import type { VerifyToken } from "./token.ts";
import { createTokenVerifier } from "./token.ts";
import type {
  CloudFrontRequest,
  CloudFrontResultResponse,
  MockGatewaysConfig,
  OriginRequestEvent,
} from "./types.ts";
import {
  createSealingKeyLoader,
  createUnsealer,
  type Unseal,
} from "./unseal.ts";

const CONTEXT = { awsRequestId: "lambda-request-1", functionVersion: "7" };
const IDS = {
  traceId: TRACE_ID,
  frontdoorRequestId: REQUEST_ID,
  lambdaRequestId: "lambda-request-1",
  functionVersion: "7",
};

const HOST = "udp.development.flex-domain00.once.service.gov.uk";
const ROUTES = new Map([["udp", HOST]]);

const SIGN = createRequestSigner(() => ({
  accessKeyId: "AKIDEXAMPLE",
  secretAccessKey: "secret",
  sessionToken: "session-token",
}));

const UNAUTHORIZED = {
  status: "401",
  statusDescription: "Unauthorized",
  headers: {
    "content-type": [{ key: "Content-Type", value: "application/json" }],
    "x-correlation-id": [{ key: "X-Correlation-Id", value: TRACE_ID }],
    "x-rejected-by": [{ key: "X-Rejected-By", value: "lambda-edge" }],
  },
  body: '{"message":"Unauthorized","type":"auth_error"}',
  bodyEncoding: "text",
};

// Stands in for the caller token's signer, which its own tests cover: the claims, as a token.
const signCallerToken = vi.fn<SignCallerToken>(({ pairwiseId, domain, jti }) =>
  Promise.resolve(`caller-token.${pairwiseId}.${domain}.${jti}`),
);

// A request with no sealed value never asks for one to be unsealed.
const unsealNothing = vi.fn<Unseal>(() =>
  Promise.reject(
    new Error("asked to unseal for a request with no sealed value"),
  ),
);

// The environment's test users and its gateways, for a handler where mocks can be chosen.
const TEST_ISSUER =
  "https://cognito-idp.eu-west-2.amazonaws.com/eu-west-2_testusers";
const MOCK_GATEWAYS = { issuer: TEST_ISSUER, gatewayIds: ["dvla", "udp"] };

function handlerWith(
  verifyToken?: VerifyToken,
  sign: SignRequest = SIGN,
  signToken: SignCallerToken = signCallerToken,
  unseal: Unseal = unsealNothing,
  mockGateways: MockGatewaysConfig | null = null,
) {
  const { fetcher } = fakeFetcher({
    [jwksUri(ISSUER)]: jwks([{ kid: KID, key: ISSUER_KEY }]),
  });
  const handler = createOriginRequestHandler({
    verifyToken: verifyToken ?? createTokenVerifier(ISSUERS, fetcher),
    routes: ROUTES,
    sign,
    signCallerToken: signToken,
    unseal,
    mockGateways,
    now: () => Date.now(),
  });

  return (event: OriginRequestEvent) => handler(event, CONTEXT);
}

function asRequest(
  result: CloudFrontRequest | CloudFrontResultResponse,
): CloudFrontRequest {
  if ("status" in result) throw new Error(`answered ${result.status}`);
  return result;
}

function asResponse(
  result: CloudFrontRequest | CloudFrontResultResponse,
): CloudFrontResultResponse {
  if (!("status" in result)) throw new Error("forwarded the request");
  return result;
}

function withBody(
  body: Partial<CloudFrontRequest["body"]>,
): OriginRequestEvent {
  const event = originRequestEvent();
  event.Records[0].cf.request.method = "POST";
  event.Records[0].cf.request.headers["content-type"] = [
    { key: "Content-Type", value: "application/json" },
  ];
  event.Records[0].cf.request.body = {
    action: "read-only",
    data: Buffer.from('{"name":"value"}').toString("base64"),
    encoding: "base64",
    inputTruncated: false,
    ...body,
  };
  return event;
}

const INTERNAL_ERROR = {
  status: "500",
  statusDescription: "Internal Server Error",
  headers: {
    "content-type": [{ key: "Content-Type", value: "application/json" }],
    "x-correlation-id": [{ key: "X-Correlation-Id", value: TRACE_ID }],
    "x-rejected-by": [{ key: "X-Rejected-By", value: "lambda-edge" }],
  },
  body: '{"message":"Internal server error","type":"server_error"}',
  bodyEncoding: "text",
};

function withToken(value: string): OriginRequestEvent {
  return originRequestEvent({
    headers: { authorization: `Bearer ${value}`, "x-correlation-id": TRACE_ID },
  });
}

// Any 16 characters of the token in the output, not only the whole token or a whole segment.
function sharedRun(output: string, value: string): string | undefined {
  for (let i = 0; i + 16 <= value.length; i++) {
    const run = value.slice(i, i + 16);
    if (output.includes(run)) return run;
  }
  return undefined;
}

let log: MockInstance<typeof console.log>;

function loggedLines(): unknown[] {
  return log.mock.calls.map(([line]) => JSON.parse(String(line)) as unknown);
}

describe("createOriginRequestHandler", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW * 1000 });
    log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("forwards a verified request to its domain, signed, without the caller's token", async () => {
    const event = originRequestEvent();
    const received = event.Records[0].cf.request;

    const forwarded = asRequest(await handlerWith()(event));

    expect(forwarded.uri).toBe("/v1/identity");
    expect(forwarded.querystring).toBe(received.querystring);
    expect(forwarded.origin).toEqual({
      custom: {
        customHeaders: {},
        domainName: HOST,
        keepaliveTimeout: 5,
        path: "",
        port: 443,
        protocol: "https",
        readTimeout: 30,
        sslProtocols: ["TLSv1.2"],
      },
    });
    expect(forwarded.headers.host).toEqual([{ key: "Host", value: HOST }]);
    expect(forwarded.headers.authorization?.[0]?.value).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/eu-west-2\/execute-api\/aws4_request, SignedHeaders=host;x-amz-date;x-amz-security-token;x-correlation-id;x-flex-secure, Signature=[0-9a-f]{64}$/,
    );
    expect(forwarded.headers["x-amz-security-token"]).toEqual([
      { key: "X-Amz-Security-Token", value: "session-token" },
    ]);
    // The caller token, for the verified token's user, the route's domain and this request, which
    // the signature covers.
    expect(forwarded.headers["x-flex-secure"]).toEqual([
      {
        key: "X-Flex-Secure",
        value: `caller-token.pairwise-id.udp.${REQUEST_ID}`,
      },
    ]);
    // What CloudFront gave it stays, unsigned.
    for (const name of [
      "x-correlation-id",
      "via",
      "user-agent",
      "x-forwarded-for",
    ]) {
      expect(forwarded.headers[name]).toEqual(received.headers[name]);
    }
    expect(loggedLines()).toEqual([
      {
        level: "INFO",
        message: "telemetry",
        ...IDS,
        domain: "udp",
        telemetry: {
          event: "origin_request_forwarded",
          details: {
            durationMs: 0,
            keysFetchMs: 0,
            unsealed: false,
          },
        },
      },
    ]);
  });

  describe("a choice of mock gateways", () => {
    // A verifier that stands in for the issuer's: the token names who it is from.
    const verifyAs: VerifyToken = (value) =>
      Promise.resolve({ pairwiseId: "pairwise-id", issuer: value });

    const choosing = (issuer: string, ...values: string[]) =>
      originRequestEvent({
        headers: {
          authorization: `Bearer ${issuer}`,
          "x-correlation-id": TRACE_ID,
          "x-flex-mock-gateways": values,
        },
      });

    const handler = (mockGateways: MockGatewaysConfig | null = MOCK_GATEWAYS) =>
      handlerWith(verifyAs, SIGN, signCallerToken, unsealNothing, mockGateways);

    beforeEach(() => {
      signCallerToken.mockClear();
    });

    const rejectedWith = (reason: string) => [
      {
        level: "INFO",
        message: "telemetry",
        ...IDS,
        telemetry: {
          event: "origin_request_mock_gateways_rejected",
          details: { durationMs: 0, reason },
        },
      },
    ];

    it("signs a test user's choice into the caller token, and forwards no header", async () => {
      const forwarded = asRequest(
        await handler()(choosing(TEST_ISSUER, "udp , dvla")),
      );

      expect(signCallerToken.mock.lastCall?.[0]).toEqual({
        pairwiseId: "pairwise-id",
        domain: "udp",
        jti: REQUEST_ID,
        mockGateways: ["udp", "dvla"],
        mockAnswers: {},
      });
      expect(forwarded.headers["x-flex-mock-gateways"]).toBeUndefined();
    });

    it("signs the answers chosen from each mock, as the test harness writes them", async () => {
      const answers = {
        udp: { getUser: "NOT_FOUND", getTopics: "mock-no-topics" },
      };

      await handler()(
        choosing(TEST_ISSUER, mockGatewaysHeader(["dvla", "udp"], answers)),
      );

      expect(signCallerToken.mock.lastCall?.[0]).toEqual({
        pairwiseId: "pairwise-id",
        domain: "udp",
        jti: REQUEST_ID,
        mockGateways: ["dvla", "udp"],
        mockAnswers: answers,
      });
    });

    it("takes whitespace around each part of a choice", async () => {
      await handler()(
        choosing(
          TEST_ISSUER,
          "udp ; getUser=NOT_FOUND ;getTopics=RATE_LIMITED , dvla",
        ),
      );

      expect(signCallerToken.mock.lastCall?.[0]).toEqual(
        expect.objectContaining({
          mockGateways: ["udp", "dvla"],
          mockAnswers: {
            udp: { getUser: "NOT_FOUND", getTopics: "RATE_LIMITED" },
          },
        }),
      );
    });

    it("signs no choice for a request that makes none", async () => {
      await handler()(withToken(TEST_ISSUER));

      expect(signCallerToken.mock.lastCall?.[0]).toEqual({
        pairwiseId: "pairwise-id",
        domain: "udp",
        jti: REQUEST_ID,
        mockGateways: [],
        mockAnswers: {},
      });
    });

    it("refuses anyone but a test user with a 403", async () => {
      const response = asResponse(await handler()(choosing(ISSUER, "udp")));

      expect(response.status).toBe("403");
      expect(JSON.parse(response.body)).toEqual({
        message: "Forbidden",
        type: "client_error",
      });
      expect(loggedLines()).toEqual(rejectedWith("not_a_test_user"));
      expect(signCallerToken).not.toHaveBeenCalled();
    });

    it("refuses a choice where the environment has no mock gateways", async () => {
      const response = asResponse(
        await handler(null)(choosing(TEST_ISSUER, "udp")),
      );

      expect(response.status).toBe("400");
      expect(loggedLines()).toEqual(rejectedWith("no_mock_gateways"));
    });

    it.each([
      ["repeated", ["udp", "dvla"]],
      ["empty_entry", ["udp,"]],
      ["empty_entry", [""]],
      ["unknown_gateway", ["udb"]],
      ["unknown_gateway", ["UDP"]],
      ["duplicate_gateway", ["udp,dvla,udp"]],
      ["too_long", [`udp${" ".repeat(1022)}`]],
      ["malformed_answer", ["udp;"]],
      ["malformed_answer", ["udp;getUser"]],
      ["malformed_answer", ["udp;getUser=NOT_FOUND=x"]],
      ["malformed_answer", ["udp;getUser=someone@example.test"]],
      ["malformed_answer", ["udp;get-user=NOT_FOUND"]],
      ["duplicate_answer", ["udp;getUser=NOT_FOUND;getUser=NOT_FOUND"]],
      ["unknown_gateway", ["udb;getUser=NOT_FOUND"]],
    ])("refuses a choice that is %s with a 400", async (reason, values) => {
      const response = asResponse(
        await handler()(choosing(TEST_ISSUER, ...values)),
      );

      expect(response.status).toBe("400");
      expect(loggedLines()).toEqual(rejectedWith(reason));
      expect(signCallerToken).not.toHaveBeenCalled();
    });
  });

  it("signs the body it forwards, and leaves the body as it was", async () => {
    const sign = vi.fn<SignRequest>(SIGN);
    const event = withBody({});
    const body = event.Records[0].cf.request.body;

    const forwarded = asRequest(await handlerWith(undefined, sign)(event));

    expect(sign).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "POST",
        body: new Uint8Array(Buffer.from('{"name":"value"}')),
      }),
    );
    expect(forwarded.body).toEqual(body);
  });

  it("signs a body CloudFront gives as text as the text's bytes", async () => {
    const sign = vi.fn<SignRequest>(SIGN);

    await handlerWith(
      undefined,
      sign,
    )(withBody({ data: '{"name":"value"}', encoding: "text" }));

    expect(sign).toHaveBeenCalledWith(
      expect.objectContaining({
        body: new Uint8Array(Buffer.from('{"name":"value"}')),
      }),
    );
  });

  it("answers a verified request for a domain it can't route with the app's 404", async () => {
    const event = originRequestEvent();
    event.Records[0].cf.request.uri = "/app/unknown/v1";

    expect(asResponse(await handlerWith()(event))).toEqual({
      status: "404",
      statusDescription: "Not found",
      headers: {
        "content-type": [{ key: "Content-Type", value: "application/json" }],
        "x-correlation-id": [{ key: "X-Correlation-Id", value: TRACE_ID }],
        "x-rejected-by": [{ key: "X-Rejected-By", value: "lambda-edge" }],
      },
      body: '{"message":"Not found","type":"client_error"}',
      bodyEncoding: "text",
    });
    expect(loggedLines()).toEqual([
      {
        level: "INFO",
        message: "telemetry",
        ...IDS,
        telemetry: {
          event: "origin_request_route_unknown",
          details: { durationMs: 0, keysFetchMs: 0 },
        },
      },
    ]);
  });

  describe("holds a verified request to the CloudFront Function's rules itself", () => {
    const REJECTED_BY = {
      "content-type": [{ key: "Content-Type", value: "application/json" }],
      "x-correlation-id": [{ key: "X-Correlation-Id", value: TRACE_ID }],
      "x-rejected-by": [{ key: "X-Rejected-By", value: "lambda-edge" }],
    };

    function refusal(event: string) {
      return [
        {
          level: "INFO",
          message: "telemetry",
          ...IDS,
          telemetry: {
            event,
            details: { durationMs: 0, keysFetchMs: 0 },
          },
        },
      ];
    }

    it.each(["HEAD", "OPTIONS", "TRACE", "get"])(
      "answers a %s with the 405, and signs nothing",
      async (method) => {
        const sign = vi.fn<SignRequest>(SIGN);
        const event = originRequestEvent();
        event.Records[0].cf.request.method = method;

        expect(asResponse(await handlerWith(undefined, sign)(event))).toEqual({
          status: "405",
          statusDescription: "Method not allowed",
          headers: {
            ...REJECTED_BY,
            allow: [{ key: "Allow", value: "GET, POST, PUT, PATCH, DELETE" }],
          },
          body: '{"message":"Method not allowed","type":"client_error"}',
          bodyEncoding: "text",
        });
        expect(sign).not.toHaveBeenCalled();
        expect(signCallerToken).not.toHaveBeenCalled();
        expect(loggedLines()).toEqual(
          refusal("origin_request_method_rejected"),
        );
      },
    );

    it.each([
      ["a dot segment written with escapes", "/app/udp/a/%2e%2e/b"],
      ["a dot segment", "/app/udp/a/../b"],
      ["an encoded slash", "/app/udp/a%2Fb"],
      ["an empty segment", "/app/udp//b"],
      ["a path outside /app", "/docs/index.html"],
      ["a domain that could not be a name", "/app/udp.example/v1"],
    ])("answers %s with the 404, and signs nothing", async (_, uri) => {
      const sign = vi.fn<SignRequest>(SIGN);
      const event = originRequestEvent();
      event.Records[0].cf.request.uri = uri;

      expect(asResponse(await handlerWith(undefined, sign)(event))).toEqual({
        status: "404",
        statusDescription: "Not found",
        headers: REJECTED_BY,
        body: '{"message":"Not found","type":"client_error"}',
        bodyEncoding: "text",
      });
      expect(sign).not.toHaveBeenCalled();
      expect(signCallerToken).not.toHaveBeenCalled();
      expect(loggedLines()).toEqual(refusal("origin_request_path_rejected"));
    });

    it.each([
      ["a POST whose body says it is something else", "POST", ["text/xml"]],
      ["a DELETE with a body that says nothing", "DELETE", []],
      ["a DELETE whose body says it is something else", "DELETE", ["text/xml"]],
      [
        "a body that says it is JSON and something else",
        "POST",
        ["application/json", "text/xml"],
      ],
    ])(
      "answers %s with the 415, and signs nothing",
      async (_, method, types) => {
        const sign = vi.fn<SignRequest>(SIGN);
        const event = withBody({});
        const request = event.Records[0].cf.request;
        request.method = method;
        if (types.length === 0) delete request.headers["content-type"];
        else {
          request.headers["content-type"] = types.map((value) => ({
            key: "Content-Type",
            value,
          }));
        }

        expect(asResponse(await handlerWith(undefined, sign)(event))).toEqual({
          status: "415",
          statusDescription: "Unsupported media type",
          headers: REJECTED_BY,
          body: '{"message":"Unsupported media type","type":"client_error"}',
          bodyEncoding: "text",
        });
        expect(sign).not.toHaveBeenCalled();
        expect(signCallerToken).not.toHaveBeenCalled();
        expect(loggedLines()).toEqual(
          refusal("origin_request_content_type_rejected"),
        );
      },
    );

    it("forwards a DELETE whose body says it is JSON", async () => {
      const event = withBody({});
      event.Records[0].cf.request.method = "DELETE";

      expect(asRequest(await handlerWith()(event)).method).toBe("DELETE");
    });

    it("asks nothing of the content type of a request without a body", async () => {
      const event = originRequestEvent({
        headers: {
          authorization: `Bearer ${token()}`,
          "content-type": "text/xml",
        },
      });

      expect(asRequest(await handlerWith()(event)).uri).toBe("/v1/identity");
    });

    it("answers a request without a valid token with the 401, whatever else is wrong with it", async () => {
      const event = originRequestEvent({ headers: {} });
      event.Records[0].cf.request.method = "OPTIONS";
      event.Records[0].cf.request.uri = "/app/udp/a/../b";

      expect(asResponse(await handlerWith()(event)).status).toBe("401");
    });
  });

  it.each([
    ["an escape that is no UTF-8", "filter=%ff", "malformed"],
    ["an escape cut short", "filter=%", "malformed"],
    ["the prototype's name", "__proto__=1", "unsignable_name"],
    [
      "one of the signature's own names",
      "X-Amz-Signature=x",
      "unsignable_name",
    ],
  ])(
    "answers a query holding %s with a 400, as the caller's fault",
    async (_, querystring, reason) => {
      const event = originRequestEvent();
      event.Records[0].cf.request.querystring = querystring;

      expect(asResponse(await handlerWith()(event))).toEqual({
        status: "400",
        statusDescription: "Bad request",
        headers: {
          "content-type": [{ key: "Content-Type", value: "application/json" }],
          "x-correlation-id": [{ key: "X-Correlation-Id", value: TRACE_ID }],
          "x-rejected-by": [{ key: "X-Rejected-By", value: "lambda-edge" }],
        },
        body: '{"message":"Bad request","type":"client_error"}',
        bodyEncoding: "text",
      });
      // One line, not an error, and nothing of the query in it.
      expect(loggedLines()).toEqual([
        {
          level: "INFO",
          message: "telemetry",
          ...IDS,
          telemetry: {
            event: "origin_request_query_rejected",
            details: { durationMs: 0, keysFetchMs: 0, reason },
          },
        },
      ]);
    },
  );

  it.each([
    ["a truncated body", withBody({ inputTruncated: true }), SIGN],
    [
      "a signature that can't be made",
      originRequestEvent(),
      () => Promise.reject(new Error("no credentials")),
    ],
    [
      "a signing header CloudFront would refuse",
      originRequestEvent(),
      () => Promise.resolve({ authorization: "AWS4\nsplit" }),
    ],
    [
      "a header the function doesn't own",
      originRequestEvent(),
      () => Promise.resolve({ authorization: "AWS4", "x-unowned": "1" }),
    ],
    [
      "a header it sets that the request repeats and the signature leaves",
      originRequestEvent({
        headers: {
          authorization: `Bearer ${token()}`,
          "x-amz-security-token": ["a", "b"],
          "x-correlation-id": TRACE_ID,
        },
      }),
      () => Promise.resolve({ authorization: "AWS4" }),
    ],
  ])("fails closed on %s, forwarding nothing", async (_, event, sign) => {
    const response = await handlerWith(undefined, sign)(event);

    expect(response).toEqual(INTERNAL_ERROR);
    expect(loggedLines()).toEqual([
      expect.objectContaining({
        level: "ERROR",
        telemetry: expect.objectContaining({
          event: "origin_request_failed",
        }) as unknown,
      }),
    ]);
  });

  it.each([
    [
      "origin_request_token_missing",
      "no-header",
      originRequestEvent({ headers: {} }),
    ],
    [
      "origin_request_token_missing",
      "no-token",
      originRequestEvent({ headers: { authorization: "Bearer" } }),
    ],
    [
      "origin_request_token_invalid",
      "repeated",
      originRequestEvent({
        headers: { authorization: [`Bearer ${token()}`, `Bearer ${token()}`] },
      }),
    ],
    [
      "origin_request_token_invalid",
      "scheme",
      originRequestEvent({ headers: { authorization: `Basic ${token()}` } }),
    ],
    [
      "origin_request_token_invalid",
      "signature",
      withToken(token({ key: OTHER_KEY })),
    ],
    [
      "origin_request_token_invalid",
      "client",
      withToken(token({ payload: { client_id: "another" } })),
    ],
    [
      "origin_request_token_expired",
      "expired",
      withToken(token({ payload: { exp: NOW - 1 } })),
    ],
  ])("answers %s (%s) with the app's 401", async (event, reason, request) => {
    const response = await handlerWith()(request);
    // Only a token the header holds reaches the verifier, which fetches the issuer's keys for it.
    const verified = !["no-header", "no-token", "repeated", "scheme"].includes(
      reason,
    );

    expect(response).toEqual(UNAUTHORIZED);
    expect(loggedLines()).toEqual([
      {
        level: "INFO",
        message: "telemetry",
        ...IDS,
        telemetry: {
          event,
          details: {
            durationMs: 0,
            ...(verified && { keysFetchMs: 0 }),
            reason,
          },
        },
      },
    ]);
  });

  it("forwards nothing when there's no key to sign the caller token with", async () => {
    const handler = handlerWith(undefined, SIGN, () =>
      Promise.reject(new Error("No signing key: the last read failed")),
    );

    const response = await handler(originRequestEvent());

    expect(response).toEqual(INTERNAL_ERROR);
    expect(loggedLines()).toEqual([
      expect.objectContaining({
        level: "ERROR",
        telemetry: expect.objectContaining({
          event: "origin_request_failed",
        }) as unknown,
      }),
    ]);
  });

  it("fails closed when the issuer's keys can't be fetched", async () => {
    const { fetcher } = fakeFetcher({});
    const handler = createOriginRequestHandler({
      verifyToken: createTokenVerifier(ISSUERS, fetcher),
      routes: ROUTES,
      sign: SIGN,
      signCallerToken,
      unseal: unsealNothing,
      mockGateways: null,
      now: () => Date.now(),
    });

    const response = await handler(originRequestEvent(), CONTEXT);

    expect(response).toEqual(INTERNAL_ERROR);
    expect(loggedLines()).toEqual([
      {
        level: "ERROR",
        message: "telemetry",
        ...IDS,
        telemetry: {
          event: "origin_request_failed",
          details: {
            durationMs: 0,
            keysFetchMs: 0,
            frames: expect.any(Array) as unknown,
          },
        },
      },
    ]);
  });

  it("says how long fetching the issuer's keys took only for the request they were fetched for", async () => {
    const handler = handlerWith();

    await handler(originRequestEvent());
    await handler(originRequestEvent());

    const [fetched, held] = loggedLines() as {
      telemetry: { details: Record<string, unknown> };
    }[];
    expect(fetched?.telemetry.details).toHaveProperty("keysFetchMs", 0);
    expect(held?.telemetry.details).not.toHaveProperty("keysFetchMs");
  });

  it("says on the request's line why a read of the signing keys failed, when it signed with the keys it held", async () => {
    const handler = handlerWith(undefined, SIGN, (claims, onKeysReadFailed) => {
      onKeysReadFailed?.("ThrottlingException");
      return signCallerToken(claims);
    });

    await handler(originRequestEvent());

    const [line] = loggedLines() as {
      telemetry: { event: string; details: Record<string, unknown> };
    }[];
    expect(line?.telemetry.event).toBe("origin_request_forwarded");
    expect(line?.telemetry.details).toHaveProperty(
      "signingKeysReadFailed",
      "ThrottlingException",
    );
  });

  it("logs where an error was thrown, and nothing it says", async () => {
    const handler = handlerWith(() => {
      throw new TypeError("SYNTHETIC-ERROR-TEXT");
    });

    const response = await handler(originRequestEvent());

    expect(asResponse(response).status).toBe("500");
    const line = log.mock.calls.map(String).join("\n");
    expect(line).not.toContain("SYNTHETIC");
    expect(line).toMatch(/origin-request\.test\.ts:\d+:\d+/);
  });

  describe("a sealed value", () => {
    const KEY = sealingKey("20261106T120000Z");
    // A value that must reach no log and no answer.
    const VALUE = "SYNTHETIC_SEALED_VALUE";
    const UNSEALED = Buffer.from(VALUE).toString("base64url");

    const BAD_REQUEST = {
      status: "400",
      statusDescription: "Bad request",
      headers: {
        "content-type": [{ key: "Content-Type", value: "application/json" }],
        "x-correlation-id": [{ key: "X-Correlation-Id", value: TRACE_ID }],
        "x-rejected-by": [{ key: "X-Rejected-By", value: "lambda-edge" }],
      },
      body: '{"message":"Bad request","type":"client_error"}',
      bodyEncoding: "text",
    };

    // The real unsealing, over a table and a KMS key that hold `aws.keys`.
    function sealingHandler(
      aws: FakeSealingAws,
      sign: SignRequest = SIGN,
      signToken: SignCallerToken = signCallerToken,
    ) {
      return handlerWith(
        undefined,
        sign,
        signToken,
        createUnsealer(
          createSealingKeyLoader({
            dynamodb: aws.dynamodb,
            kms: aws.kms,
            tableName: SEALING_TABLE,
          }),
        ),
      );
    }

    function sealedEvent(
      sealed: string | readonly string[],
      headers: Record<string, string | readonly string[]> = {},
    ): OriginRequestEvent {
      return originRequestEvent({
        headers: {
          authorization: `Bearer ${token()}`,
          "x-correlation-id": TRACE_ID,
          "x-flex-sealed": sealed,
          ...headers,
        },
      });
    }

    function sealedRefusal(reason: string, sealingKeyId?: string) {
      return [
        {
          level: "INFO",
          message: "telemetry",
          ...IDS,
          telemetry: {
            event: "origin_request_sealed_rejected",
            details: {
              durationMs: 0,
              keysFetchMs: 0,
              reason,
              ...(sealingKeyId !== undefined && { sealingKeyId }),
            },
          },
        },
      ];
    }

    it("is unsealed and sent to its domain as x-flex-unsealed, under the signature", async () => {
      const aws = fakeSealingAws([KEY]);
      const sign = vi.fn<SignRequest>(SIGN);

      const forwarded = asRequest(
        await sealingHandler(aws, sign)(sealedEvent(await seal(VALUE, KEY))),
      );

      expect(forwarded.headers["x-flex-unsealed"]).toEqual([
        { key: "X-Flex-Unsealed", value: UNSEALED },
      ]);
      expect(forwarded.headers).not.toHaveProperty("x-flex-sealed");
      expect(sign).toHaveBeenCalledWith(
        expect.objectContaining({
          headers: expect.objectContaining({
            "x-flex-unsealed": UNSEALED,
          }) as unknown,
        }),
      );
      expect(forwarded.headers.authorization?.[0]?.value).toContain(
        "SignedHeaders=host;x-amz-date;x-amz-security-token;x-correlation-id;x-flex-secure;x-flex-unsealed,",
      );
      expect(aws.reads()).toHaveLength(1);
      expect(loggedLines()).toEqual([
        {
          level: "INFO",
          message: "telemetry",
          ...IDS,
          domain: "udp",
          telemetry: {
            event: "origin_request_forwarded",
            details: {
              durationMs: 0,
              keysFetchMs: 0,
              unsealed: true,
              sealingKeyId: KEY.kid,
            },
          },
        },
      ]);
    });

    it("reads no sealing key for a request without one", async () => {
      const aws = fakeSealingAws([KEY]);

      const forwarded = asRequest(
        await sealingHandler(aws)(originRequestEvent()),
      );

      expect(forwarded.headers).not.toHaveProperty("x-flex-unsealed");
      expect(aws.reads()).toHaveLength(0);
      expect(aws.decrypts()).toHaveLength(0);
    });

    it.each<[string, string | readonly string[]]>([
      ["once", "forged"],
      ["twice", ["forged", "forged-again"]],
    ])(
      "never sends on an x-flex-unsealed the request came with, sent %s",
      async (_, forged) => {
        const aws = fakeSealingAws([KEY]);
        const handler = sealingHandler(aws);

        const without = asRequest(
          await handler(
            originRequestEvent({
              headers: {
                authorization: `Bearer ${token()}`,
                "x-flex-unsealed": forged,
              },
            }),
          ),
        );
        const withSealed = asRequest(
          await handler(
            sealedEvent(await seal(VALUE, KEY), { "x-flex-unsealed": forged }),
          ),
        );

        expect(without.headers).not.toHaveProperty("x-flex-unsealed");
        expect(without.headers.authorization?.[0]?.value).not.toContain(
          "x-flex-unsealed",
        );
        expect(withSealed.headers["x-flex-unsealed"]).toEqual([
          { key: "X-Flex-Unsealed", value: UNSEALED },
        ]);
      },
    );

    // Every refusal is the one answer, whichever step refused, and reads only what it needed to.
    it.each<{
      refused: string;
      sealed: () => Promise<string | readonly string[]>;
      reason: string;
      reads: number;
      keys?: readonly ReturnType<typeof sealingKey>[];
      sealingKeyId?: string;
    }>([
      {
        refused: "sent twice",
        sealed: async () => [await seal(VALUE, KEY), await seal(VALUE, KEY)],
        reason: "repeated",
        reads: 0,
      },
      {
        refused: "over the limit",
        sealed: () => seal(new Uint8Array(3000), KEY),
        reason: "too_long",
        reads: 0,
      },
      {
        refused: "that isn't five parts",
        sealed: async () => (await seal(VALUE, KEY)).replace(".", ""),
        reason: "malformed",
        reads: 0,
      },
      {
        refused: "that isn't base64url",
        sealed: async () => `${await seal(VALUE, KEY)}=`,
        reason: "malformed",
        reads: 0,
      },
      {
        refused: "whose header isn't an object",
        sealed: async () => withHeader(await seal(VALUE, KEY), [VALUE]),
        reason: "header",
        reads: 0,
      },
      {
        refused: "whose header holds another member",
        sealed: async () =>
          withHeader(await seal(VALUE, KEY), {
            alg: "RSA-OAEP-256",
            enc: "A256GCM",
            kid: KEY.kid,
            domain: "udp",
            crit: [VALUE],
          }),
        reason: "header_member",
        reads: 0,
      },
      {
        refused: "sealed with another algorithm",
        sealed: () => seal(VALUE, KEY, { alg: "RSA-OAEP" }),
        reason: "algorithm",
        reads: 0,
      },
      {
        refused: "whose key ID isn't one",
        sealed: async () =>
          withHeader(await seal(VALUE, KEY), {
            alg: "RSA-OAEP-256",
            enc: "A256GCM",
            kid: VALUE,
            domain: "udp",
          }),
        reason: "key_id",
        reads: 0,
      },
      {
        refused: "sealed for another domain",
        sealed: () => seal(VALUE, KEY, { domain: "other" }),
        reason: "domain",
        reads: 0,
      },
      {
        refused: "sealed to a key the table doesn't hold",
        sealed: () => seal(VALUE, sealingKey("20261101T120000Z")),
        reason: "unknown_key",
        reads: 1,
      },
      {
        refused: "sealed to a key that hasn't started",
        sealed: () => seal(VALUE, KEY),
        reason: "key_not_started",
        reads: 1,
        keys: [{ ...KEY, activeFrom: NOW + 60 }],
        sealingKeyId: KEY.kid,
      },
      {
        refused: "whose tag doesn't match",
        sealed: async () =>
          withPart(await seal(VALUE, KEY), 4, (tag) => tag.reverse()),
        reason: "undecryptable",
        reads: 1,
        sealingKeyId: KEY.kid,
      },
    ])(
      "$refused is answered with the one 400, and forwards nothing",
      async ({ sealed, reason, reads, keys, sealingKeyId }) => {
        const aws = fakeSealingAws(keys ?? [KEY]);
        const sign = vi.fn<SignRequest>(SIGN);

        const response = await sealingHandler(
          aws,
          sign,
        )(sealedEvent(await sealed()));

        expect(response).toEqual(BAD_REQUEST);
        expect(sign).not.toHaveBeenCalled();
        expect(aws.reads()).toHaveLength(reads);
        expect(loggedLines()).toEqual(sealedRefusal(reason, sealingKeyId));
        expect(log.mock.calls.map(String).join("\n")).not.toContain(
          "SYNTHETIC",
        );
      },
    );

    it("is refused from the first request after its key is revoked", async () => {
      const aws = fakeSealingAws([KEY]);
      const handler = sealingHandler(aws);
      const sealed = await seal(VALUE, KEY);
      asRequest(await handler(sealedEvent(sealed)));

      // Revoked: rotation removes it from the table.
      aws.keys = [];

      expect(await handler(sealedEvent(sealed))).toEqual(BAD_REQUEST);
      expect(aws.decrypts()).toHaveLength(1);
    });

    it("is unsealed with a key that has stopped, while the table holds it", async () => {
      const stopped = { ...KEY, activeFrom: NOW - 100, activeUntil: NOW - 50 };
      const aws = fakeSealingAws([stopped]);

      const forwarded = asRequest(
        await sealingHandler(aws)(sealedEvent(await seal(VALUE, KEY))),
      );

      expect(forwarded.headers["x-flex-unsealed"]?.[0]?.value).toBe(UNSEALED);
    });

    it("is answered with a 500 when the keys can't be read, and the next request reads again", async () => {
      const aws = fakeSealingAws([KEY]);
      const handler = sealingHandler(aws);
      const sealed = await seal(VALUE, KEY);

      aws.tableDown = true;
      expect(await handler(sealedEvent(sealed))).toEqual(INTERNAL_ERROR);
      expect(loggedLines()).toEqual([
        expect.objectContaining({
          level: "ERROR",
          telemetry: expect.objectContaining({
            event: "origin_request_failed",
          }) as unknown,
        }),
      ]);
      // A request with no sealed value is forwarded all the while.
      asRequest(await handler(originRequestEvent()));
      aws.tableDown = false;

      const forwarded = asRequest(await handler(sealedEvent(sealed)));
      expect(forwarded.headers["x-flex-unsealed"]?.[0]?.value).toBe(UNSEALED);
      expect(aws.reads()).toHaveLength(2);
    });

    it("is unsealed while the caller token is signed, not after it", async () => {
      // Each waits for the other to have started, so one after the other would never finish.
      let started = 0;
      let release: () => void = () => undefined;
      const both = new Promise<void>((resolve) => {
        release = resolve;
      });
      const begin = () => {
        started += 1;
        if (started === 2) release();
        return both;
      };
      const handler = handlerWith(
        undefined,
        SIGN,
        async () => {
          await begin();
          return "caller-token";
        },
        async ({ kid }) => {
          await begin();
          return { value: UNSEALED, kid };
        },
      );

      const forwarded = asRequest(
        await handler(sealedEvent(await seal(VALUE, KEY))),
      );

      expect(forwarded.headers["x-flex-unsealed"]?.[0]?.value).toBe(UNSEALED);
    });

    it("forwards nothing when there's no key to sign the caller token with, whatever it holds", async () => {
      const aws = fakeSealingAws([KEY]);
      const handler = sealingHandler(aws, SIGN, () =>
        Promise.reject(new Error("No signing key: the last read failed")),
      );

      expect(await handler(sealedEvent(await seal(VALUE, KEY)))).toEqual(
        INTERNAL_ERROR,
      );
      expect(
        await handler(
          sealedEvent(await seal(VALUE, sealingKey("20261101T120000Z"))),
        ),
      ).toEqual(INTERNAL_ERROR);
    });

    it.each<[string, (event: OriginRequestEvent) => void, string]>([
      [
        "the token",
        (event) => delete event.Records[0].cf.request.headers.authorization,
        "401",
      ],
      [
        "the route",
        (event) => {
          event.Records[0].cf.request.uri = "/app/unknown/v1";
        },
        "404",
      ],
    ])("is looked at only after %s", async (_, change, status) => {
      const aws = fakeSealingAws([KEY]);
      const event = sealedEvent("not a sealed value");
      change(event);

      expect(asResponse(await sealingHandler(aws)(event)).status).toBe(status);
      expect(aws.reads()).toHaveLength(0);
    });

    it("reaches no log and no answer, sealed or unsealed", async () => {
      const aws = fakeSealingAws([KEY]);
      const sealed = await seal(VALUE, KEY);
      const handler = sealingHandler(aws);

      const forwarded = asRequest(await handler(sealedEvent(sealed)));
      aws.tableDown = true;
      const failed = await handler(sealedEvent(sealed));
      aws.tableDown = false;
      aws.keys = [];
      const refused = await handler(sealedEvent(sealed));
      const quoting = handlerWith(undefined, SIGN, signCallerToken, () => {
        throw new Error(`could not unseal ${sealed} to ${VALUE}`);
      });
      const thrown = await quoting(sealedEvent(sealed));

      expect(forwarded.headers["x-flex-unsealed"]?.[0]?.value).toBe(UNSEALED);
      const output = [
        ...log.mock.calls.map(String),
        JSON.stringify([failed, refused, thrown]),
      ].join("\n");
      expect(log.mock.calls).toHaveLength(4);
      expect(output).not.toContain("SYNTHETIC");
      expect(output).not.toContain(UNSEALED);
      expect(sharedRun(output, sealed)).toBeUndefined();
    });
  });

  describe("never logs or answers with the token or its claims", () => {
    const claims = {
      iss: ISSUER,
      client_id: "SYNTHETIC-CLIENT",
      token_use: "SYNTHETIC-USE",
      username: "SYNTHETIC-PAIRWISE-ID",
    };
    const verifiedToken = token({
      payload: { username: "SYNTHETIC-PAIRWISE-ID" },
    });
    const refused = [
      token({ payload: { ...claims, iss: "https://SYNTHETIC-ISSUER" } }),
      token({ payload: { ...claims, token_use: "access" } }),
      token({ payload: claims }),
      token({ payload: { ...claims, exp: NOW - 1 } }),
      token({ payload: claims, key: OTHER_KEY }),
    ];

    it.each([verifiedToken, ...refused])("for %#", async (value) => {
      const response = await handlerWith()(withToken(value));
      // The caller token carries the user's ID to the domain, which is what it is for.
      if (!("status" in response)) delete response.headers["x-flex-secure"];

      const output = [
        JSON.stringify(response),
        ...log.mock.calls.map(String),
      ].join("\n");
      expect(output).not.toContain("SYNTHETIC");
      expect(sharedRun(output, value)).toBeUndefined();
    });

    it("when verification throws an error that quotes the token", async () => {
      const handler = handlerWith((value) => {
        throw new Error(`Invalid token ${value} SYNTHETIC`);
      });

      const response = await handler(withToken(verifiedToken));

      const output = [
        JSON.stringify(response),
        ...log.mock.calls.map(String),
      ].join("\n");
      expect(output).not.toContain("SYNTHETIC");
      expect(sharedRun(output, verifiedToken)).toBeUndefined();
    });
  });
});
