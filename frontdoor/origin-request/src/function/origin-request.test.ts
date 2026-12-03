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
const signCallerToken = vi.fn<SignCallerToken>(({ pairwiseId, jti }) =>
  Promise.resolve(`caller-token.${pairwiseId}.${jti}`),
);

// The environment's test users and its gateways, for a handler where mocks can be chosen.
const TEST_ISSUER =
  "https://cognito-idp.eu-west-2.amazonaws.com/eu-west-2_testusers";
const MOCK_GATEWAYS = { issuer: TEST_ISSUER, gatewayIds: ["dvla", "udp"] };

function handlerWith(
  verifyToken?: VerifyToken,
  sign: SignRequest = SIGN,
  signToken: SignCallerToken = signCallerToken,
  mockGateways: MockGatewaysConfig | null = null,
) {
  const { fetcher } = fakeFetcher({
    [jwksUri(ISSUER)]: jwks([{ kid: KID, key: ISSUER_KEY }]),
  });
  return createOriginRequestHandler({
    verifyToken: verifyToken ?? createTokenVerifier(ISSUERS, fetcher),
    routes: ROUTES,
    sign,
    signCallerToken: signToken,
    mockGateways,
  });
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
    // The caller token, for the verified token's user and this request, which the signature covers.
    expect(forwarded.headers["x-flex-secure"]).toEqual([
      {
        key: "X-Flex-Secure",
        value: `caller-token.pairwise-id.${REQUEST_ID}`,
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
        telemetry: {
          event: "origin_request_forwarded",
          details: { traceId: TRACE_ID, requestId: REQUEST_ID, domain: "udp" },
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
      handlerWith(verifyAs, SIGN, signCallerToken, mockGateways);

    beforeEach(() => {
      signCallerToken.mockClear();
    });

    const rejectedWith = (reason: string) => [
      {
        level: "INFO",
        message: "telemetry",
        telemetry: {
          event: "origin_request_mock_gateways_rejected",
          details: { traceId: TRACE_ID, requestId: REQUEST_ID, reason },
        },
      },
    ];

    it("signs a test user's choice into the caller token, and forwards no header", async () => {
      const forwarded = asRequest(
        await handler()(choosing(TEST_ISSUER, "udp , dvla")),
      );

      expect(signCallerToken).toHaveBeenLastCalledWith({
        pairwiseId: "pairwise-id",
        jti: REQUEST_ID,
        mockGateways: ["udp", "dvla"],
      });
      expect(forwarded.headers["x-flex-mock-gateways"]).toBeUndefined();
    });

    it("signs no choice for a request that makes none", async () => {
      await handler()(withToken(TEST_ISSUER));

      expect(signCallerToken).toHaveBeenLastCalledWith({
        pairwiseId: "pairwise-id",
        jti: REQUEST_ID,
        mockGateways: [],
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
        telemetry: {
          event: "origin_request_route_unknown",
          details: { traceId: TRACE_ID, requestId: REQUEST_ID },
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
          telemetry: {
            event,
            details: { traceId: TRACE_ID, requestId: REQUEST_ID },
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
          telemetry: {
            event: "origin_request_query_rejected",
            details: { traceId: TRACE_ID, requestId: REQUEST_ID, reason },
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

    expect(response).toEqual(UNAUTHORIZED);
    expect(loggedLines()).toEqual([
      {
        level: "INFO",
        message: "telemetry",
        telemetry: {
          event,
          details: { traceId: TRACE_ID, requestId: REQUEST_ID, reason },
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
      mockGateways: null,
    });

    const response = await handler(originRequestEvent());

    expect(response).toEqual(INTERNAL_ERROR);
    expect(loggedLines()).toEqual([
      {
        level: "ERROR",
        message: "telemetry",
        telemetry: {
          event: "origin_request_failed",
          details: {
            traceId: TRACE_ID,
            requestId: REQUEST_ID,
            frames: expect.any(Array) as unknown,
          },
        },
      },
    ]);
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
