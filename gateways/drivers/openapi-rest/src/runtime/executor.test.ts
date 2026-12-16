import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import type { BrandedHandler } from "@repo/gateway-config";
import { defineGateway } from "@repo/gateway-config";
import type {
  OperationHandler,
  SecretProvider,
  Validator,
} from "@repo/gateway-core";
import {
  createHandler,
  createLogger,
  createSecretProvider,
  GatewayError,
} from "@repo/gateway-runtime";
import {
  afterEach,
  assert,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import {
  fakeFetch,
  fakeSecret,
  headerOf,
  json,
  passthroughContext,
} from "../../test/helpers.ts";
import type {
  OpenApiRestAuth,
  OpenApiRestAuthInstance,
} from "../config/auth.ts";
import { apiKey, defineAuth } from "../config/auth.ts";
import type { OpenApiRestDriverConfig } from "../config/definition.ts";
import { openapiRest } from "../config/definition.ts";
import { defineHandler } from "../config/handler.ts";
import { fromSecret, type SecretField } from "../config/secret-field.ts";
import { encodePathParam } from "../path.ts";
import { buildExecutor, createExecutor } from "./executor.ts";

const SPEC = "https://example.test/openapi.yml";
const TARGET = "https://api.test";
const ARN = "arn:aws:secretsmanager:eu-west-2:123456789012:secret:x-AbCdEf";
const DRIVER = openapiRest({
  spec: SPEC,
  auth: [],
  headers: { "x-api-version": "2" },
});

// A gateway that sends no credential still has a secret, and reads nothing from it.
function emptySecret(): SecretProvider {
  return fakeSecret({}).provider;
}

// A token sent as it is kept, in the Authorization header, from the secret's "token" field.
const TOKEN = apiKey({ header: "authorization", key: fromSecret("token") });

// A handler is any value from defineHandler; it lives wherever the config author puts it.
const customHandler = defineHandler(async (input: { id: string }, client) => {
  const response = await client.request({
    method: "GET",
    path: `/custom/${encodePathParam(input.id, "custom handler")}`,
    headers: { "x-custom": "yes" },
  });
  return { outcome: "custom", data: { status: response.status } };
});

const gateway = defineGateway({
  id: "users",
  driver: DRIVER,
  operations: {
    getUser: {
      upstream: "GET /users/{id}",
      parameters: {
        userId: { in: "path", name: "id" },
        token: { in: "header", name: "x-token" },
      },
    },
    createUser: { upstream: "POST /users" },
    custom: {
      upstream: "GET /custom/{id}",
      parameters: { id: { in: "path" } },
      handler: customHandler,
    },
  },
});

// One operation on a driver with the given auth; the shape most tests here need.
function gatewayWith(
  auth: readonly OpenApiRestAuth[],
  driver: Partial<OpenApiRestDriverConfig> = {},
) {
  return defineGateway({
    id: "x",
    driver: openapiRest({ spec: SPEC, auth, ...driver }),
    operations: { op: { upstream: "GET /x" } },
  });
}

const accept: Validator = Object.assign(
  (_data: unknown): _data is unknown => true,
  { errors: null },
);

async function rejection(promise: Promise<unknown>): Promise<Error> {
  const err = await promise.then(
    () => new Error("did not reject"),
    (e: unknown) => e,
  );
  assert.instanceOf(err, Error);
  return err;
}

describe("createExecutor", () => {
  it("is carried by the driver definition, as an entrypoint reaches it", async () => {
    const config = gatewayWith([]);
    const execute = await config.driver.createExecutor(config, {
      target: TARGET,
      secret: emptySecret(),
    });
    expect(execute).toBeTypeOf("function");
  });

  it("types an operation's handler against the driver's branded handler", () => {
    const plain = (input: unknown) =>
      Promise.resolve({ outcome: "ok", data: input });
    const foreign = plain as unknown as BrandedHandler<"other", typeof plain>;
    const gw = defineGateway({
      id: "x",
      driver: DRIVER,
      operations: {
        wrongInput: {
          upstream: "GET /x",
          // @ts-expect-error a handler must accept unknown input and the client
          handler: (input: string) =>
            Promise.resolve({ outcome: "ok", data: input }),
        },
        unbranded: {
          upstream: "GET /x",
          // @ts-expect-error a plain function was not written through this driver's defineHandler
          handler: plain,
        },
        foreign: {
          upstream: "GET /x",
          // @ts-expect-error a handler branded for another driver is rejected
          handler: foreign,
        },
      },
    });
    // The branding is a type-level check; each handler is still carried as written.
    expect(Object.keys(gw.operations)).toEqual([
      "wrongInput",
      "unbranded",
      "foreign",
    ]);
    expect(gw.operations).toMatchObject({
      unbranded: { handler: plain },
      foreign: { handler: foreign },
    });
  });

  it("rejects a handler that is not a function", async () => {
    const broken = defineGateway({
      id: "x",
      driver: DRIVER,
      operations: {
        op: {
          upstream: "GET /x",
          handler: {} as unknown as OperationHandler as typeof customHandler,
        },
      },
    });
    await expect(
      createExecutor(broken, { target: TARGET, secret: emptySecret() }),
    ).rejects.toThrow('Operation "op": handler must be a function');
  });

  it("checks configuration before it retrieves the secret", async () => {
    const secret = fakeSecret({});
    await expect(
      createExecutor(gateway, { target: "nope", secret: secret.provider }),
    ).rejects.toThrow(/absolute http or https URL/);
    expect(secret.reads()).toBe(0);
  });

  it("sends each part's headers, in order, each part shown what the ones before it set", async () => {
    const ff = fakeFetch(() => json(200, {}));
    const seen: (string | null)[] = [];
    const after = defineAuth({
      headers: ["x-after"],
      fields: [],
      create: () => ({
        headers: ({ headers }) => {
          seen.push(headers.get("x-api-key"));
          return Promise.resolve({ "x-after": "yes" });
        },
      }),
    });
    const execute = await buildExecutor(
      gatewayWith([
        apiKey({ header: "X-Api-Key", key: fromSecret("apiKey") }),
        after,
      ]),
      { target: TARGET, secret: fakeSecret({ apiKey: "key" }).provider },
      { fetch: ff.fetch },
    );
    await execute(passthroughContext(), "op", {});
    expect(seen).toEqual(["key"]);
    expect(headerOf(ff.calls[0], "x-api-key")).toBe("key");
    expect(headerOf(ff.calls[0], "x-after")).toBe("yes");
  });

  it("shows each part the address being sent, whatever a part before it did to its copy", async () => {
    const ff = fakeFetch(() => json(200, {}));
    const seen: string[] = [];
    const mutating = defineAuth({
      headers: ["x-before"],
      fields: [],
      create: () => ({
        headers: ({ url }) => {
          url.pathname = "/changed-by-auth";
          return Promise.resolve({});
        },
      }),
    });
    const after = defineAuth({
      headers: ["x-after"],
      fields: [],
      create: () => ({
        headers: ({ url }) => {
          seen.push(url.href);
          return Promise.resolve({});
        },
      }),
    });
    const execute = await buildExecutor(
      gatewayWith([mutating, after]),
      { target: TARGET, secret: emptySecret() },
      { fetch: ff.fetch },
    );
    await execute(passthroughContext(), "op", {});
    expect(seen).toEqual([`${TARGET}/x`]);
    expect(ff.calls[0]?.url).toBe(`${TARGET}/x`);
  });

  it("sends no credential with no parts, and reads nothing the configuration did not name", async () => {
    const ff = fakeFetch(() => json(200, {}));
    const execute = await buildExecutor(
      gatewayWith([]),
      {
        target: TARGET,
        // A secret an upstream provides may hold fields no part reads.
        secret: fakeSecret({ apiAccountId: "SYNTHETIC" }).provider,
      },
      { fetch: ff.fetch },
    );
    await execute(passthroughContext(), "op", {});
    expect(headerOf(ff.calls[0], "authorization")).toBeNull();
  });

  it("logs each optional field the secret does not hold as it starts, by name only", async () => {
    const logged: { message: string; fields: unknown }[] = [];
    const log = {
      info: (message: string, fields?: unknown) => {
        logged.push({ message, fields });
      },
      warn: () => undefined,
    };
    await buildExecutor(
      gatewayWith(
        [
          apiKey({ header: "x-api-key", key: fromSecret("apiKey") }),
          apiKey({
            header: "x-partner-key",
            key: fromSecret("partnerKey", { optional: true }),
          }),
          apiKey({
            header: "x-other-key",
            key: fromSecret("otherKey", { optional: true }),
          }),
        ],
        { target: fromSecret("apiUrl", { optional: true }) },
      ),
      {
        target: TARGET,
        secret: fakeSecret({
          apiKey: "SYNTHETIC-KEY",
          otherKey: "SYNTHETIC-OTHER",
        }).provider,
        log,
      },
      { fetch: fakeFetch(() => json(200, {})).fetch },
    );
    expect(logged).toEqual([
      {
        message:
          "An optional secret field is absent; what reads it goes without",
        fields: { field: "apiUrl" },
      },
      {
        message:
          "An optional secret field is absent; what reads it goes without",
        fields: { field: "partnerKey" },
      },
    ]);
  });

  it("refuses two parts that own the same header", async () => {
    await expect(
      createExecutor(
        gatewayWith([
          TOKEN,
          apiKey({ header: "Authorization", key: fromSecret("other") }),
        ]),
        { target: TARGET, secret: emptySecret() },
      ),
    ).rejects.toThrow(
      'Driver auth: header "authorization" is owned by more than one part',
    );
  });

  it("does not initialise on a missing or invalid secret, and never quotes it", async () => {
    const missing = await rejection(
      createExecutor(gatewayWith([TOKEN]), {
        target: TARGET,
        secret: emptySecret(),
      }),
    );
    expect(missing).toBeInstanceOf(GatewayError);
    expect(missing.message).toBe('Gateway "x" secret field "token" is missing');

    const invalid = await rejection(
      createExecutor(gatewayWith([TOKEN]), {
        target: TARGET,
        secret: fakeSecret({ token: "SYNTHETIC\nSECRET" }).provider,
      }),
    );
    expect(invalid.message).toBe(
      'Gateway "x" secret field "token" holds a character or a surrounding space it cannot be sent with',
    );
    expect(invalid.message).not.toContain("SYNTHETIC");

    const unavailable = new GatewayError(
      "INTERNAL",
      "Gateway secret retrieval failed: AccessDeniedException",
    );
    const failing: SecretProvider = { get: () => Promise.reject(unavailable) };
    expect(
      await rejection(
        createExecutor(gatewayWith([TOKEN]), {
          target: TARGET,
          secret: failing,
        }),
      ),
    ).toBe(unavailable);
  });

  it("rejects auth that is not a list of parts, a part that is not one, and one whose create returns no instance", async () => {
    await expect(
      createExecutor(gatewayWith({} as unknown as readonly OpenApiRestAuth[]), {
        target: TARGET,
        secret: emptySecret(),
      }),
    ).rejects.toThrow(/driver auth must be a list of authentication parts/);
    await expect(
      createExecutor(gatewayWith([{} as unknown as OpenApiRestAuth]), {
        target: TARGET,
        secret: emptySecret(),
      }),
    ).rejects.toThrow(
      /driver auth part 0 must be a definition with headers, fields and create/,
    );

    const broken = defineAuth({
      headers: [],
      fields: [],
      create: () => undefined as unknown as OpenApiRestAuthInstance,
    });
    await expect(
      createExecutor(gatewayWith([broken]), {
        target: TARGET,
        secret: emptySecret(),
      }),
    ).rejects.toThrow(
      /auth part 0 create\(\) must return an instance with a headers function/,
    );
  });

  it("rejects an auth definition declaring a reserved header", async () => {
    const reserved = defineAuth({
      headers: ["host"],
      fields: [],
      create: () => ({ headers: () => Promise.resolve({}) }),
    });
    await expect(
      createExecutor(gatewayWith([reserved]), {
        target: TARGET,
        secret: emptySecret(),
      }),
    ).rejects.toThrow(
      'Driver auth headers: header "host" is set by the driver',
    );
  });

  it("reserves the authentication's headers against static headers and mappings", async () => {
    const staticCollision = gatewayWith([TOKEN], {
      headers: { Authorization: "Bearer static" },
    });
    await expect(
      createExecutor(staticCollision, {
        target: TARGET,
        secret: fakeSecret({ token: "tok" }).provider,
      }),
    ).rejects.toThrow(
      /header "authorization" is reserved by the driver's authentication/,
    );

    const mappingCollision = defineGateway({
      id: "x",
      driver: openapiRest({
        spec: SPEC,
        auth: [apiKey({ header: "X-Api-Key", key: fromSecret("apiKey") })],
      }),
      operations: {
        op: {
          upstream: "GET /x",
          parameters: { key: { in: "header", name: "x-api-key" } },
        },
      },
    });
    await expect(
      createExecutor(mappingCollision, {
        target: TARGET,
        secret: fakeSecret({ apiKey: "k" }).provider,
      }),
    ).rejects.toThrow(
      /maps to header "x-api-key", which is reserved by the driver/,
    );
  });

  it("keeps the authentication's header when a handler tries to set it", async () => {
    const ff = fakeFetch(() => json(200, {}));
    const override = defineHandler(async (_input: unknown, client) =>
      client.invoke({
        method: "GET",
        path: "/x",
        headers: { authorization: "Bearer SYNTHETIC" },
      }),
    );
    const execute = await buildExecutor(
      defineGateway({
        id: "x",
        driver: openapiRest({ spec: SPEC, auth: [TOKEN] }),
        operations: { op: { upstream: "GET /x", handler: override } },
      }),
      { target: TARGET, secret: fakeSecret({ token: "tok" }).provider },
      { fetch: ff.fetch },
    );
    const err = await rejection(execute(passthroughContext(), "op", {}));
    expect(err).toMatchObject({ code: "INTERNAL" });
    expect(err.message).toMatch(/reserved by the driver's authentication/);
    expect(err.message).not.toContain("SYNTHETIC");
    expect(ff.calls).toHaveLength(0);
  });

  it("rejects a header the authentication did not declare", async () => {
    const ff = fakeFetch(() => json(200, {}));
    const undeclared = defineAuth({
      headers: ["authorization"],
      fields: [],
      create: () => ({
        headers: () =>
          Promise.resolve({ authorization: "Bearer t", "X-Extra": "1" }),
      }),
    });
    const execute = await buildExecutor(
      gatewayWith([undeclared]),
      { target: TARGET, secret: emptySecret() },
      { fetch: ff.fetch },
    );
    await expect(execute(passthroughContext(), "op", {})).rejects.toMatchObject(
      {
        code: "INTERNAL",
        message:
          'Operation "op": authentication set header "x-extra", which its definition does not declare',
      },
    );
    expect(ff.calls).toHaveLength(0);
  });

  it("rejects authentication that gives anything but a record of header values", async () => {
    const ff = fakeFetch(() => json(200, {}));
    const listing = defineAuth({
      headers: ["authorization"],
      fields: [],
      create: () => ({
        headers: () =>
          Promise.resolve(["Bearer t"] as unknown as Record<string, string>),
      }),
    });
    const execute = await buildExecutor(
      gatewayWith([listing]),
      { target: TARGET, secret: emptySecret() },
      { fetch: ff.fetch },
    );
    await expect(execute(passthroughContext(), "op", {})).rejects.toMatchObject(
      {
        code: "INTERNAL",
        message:
          'Authentication must return a record of header values for operation "op"',
      },
    );
    expect(ff.calls).toHaveLength(0);
  });

  it("rejects a config for another driver", async () => {
    const other = defineGateway({
      id: "x",
      driver: { type: "other", spec: "" } as unknown as typeof DRIVER,
      operations: { op: { upstream: "GET /x" } },
    });
    await expect(
      createExecutor(other, { target: TARGET, secret: emptySecret() }),
    ).rejects.toThrow(/driver type must be "openapi-rest"/);
  });

  it("rejects an operation config at creation", async () => {
    const broken = defineGateway({
      id: "x",
      driver: DRIVER,
      operations: {
        op: {
          upstream: "GET /x/{id}",
          // The type check would reject "nope"; the cast lets the runtime check be exercised.
          parameters: {
            id: { in: "path" },
            f: { in: "path", name: "nope" as "id" },
          },
        },
      },
    });
    await expect(
      createExecutor(broken, { target: TARGET, secret: emptySecret() }),
    ).rejects.toThrow(/"\{nope\}", which is not in the template/);
  });

  it("rejects a non-positive maxResponseBytes on the driver", async () => {
    await expect(
      createExecutor(gatewayWith([], { maxResponseBytes: 0 }), {
        target: TARGET,
        secret: emptySecret(),
      }),
    ).rejects.toThrow(/Driver maxResponseBytes must be a positive integer/);
  });

  it("rejects reserved static headers on the driver", async () => {
    await expect(
      createExecutor(gatewayWith([], { headers: { host: "x" } }), {
        target: TARGET,
        secret: emptySecret(),
      }),
    ).rejects.toThrow(/Driver headers: header "host"/);
  });
});

describe("where the upstream is", () => {
  const API_URL = fromSecret("apiUrl");

  it("sends to the address the secret field names, over FLEX_UPSTREAM_TARGET", async () => {
    const ff = fakeFetch(() => json(200, {}));
    const execute = await buildExecutor(
      gatewayWith([], { target: API_URL }),
      {
        target: "https://environment.test",
        secret: fakeSecret({ apiUrl: "https://secret.test/prod" }).provider,
      },
      { fetch: ff.fetch },
    );
    await execute(passthroughContext(), "op", {});
    expect(ff.calls[0]?.url).toBe("https://secret.test/prod/x");
  });

  it("needs no FLEX_UPSTREAM_TARGET where the secret names the address", async () => {
    const ff = fakeFetch(() => json(200, {}));
    const execute = await buildExecutor(
      gatewayWith([], { target: API_URL }),
      { secret: fakeSecret({ apiUrl: "https://secret.test" }).provider },
      { fetch: ff.fetch },
    );
    await execute(passthroughContext(), "op", {});
    expect(ff.calls[0]?.url).toBe("https://secret.test/x");
  });

  it("falls back to FLEX_UPSTREAM_TARGET where an optional field is absent", async () => {
    const ff = fakeFetch(() => json(200, {}));
    const execute = await buildExecutor(
      gatewayWith([], { target: fromSecret("apiUrl", { optional: true }) }),
      { target: "https://environment.test", secret: emptySecret() },
      { fetch: ff.fetch },
    );
    await execute(passthroughContext(), "op", {});
    expect(ff.calls[0]?.url).toBe("https://environment.test/x");
  });

  it("refuses to start with no address, before it reads the secret", async () => {
    const secret = fakeSecret({});
    await expect(
      createExecutor(gatewayWith([]), { secret: secret.provider }),
    ).rejects.toThrow(
      'Gateway "x" has no upstream: set FLEX_UPSTREAM_TARGET, or name the secret field that holds it as the driver\'s target',
    );
    expect(secret.reads()).toBe(0);
  });

  it("refuses to start where an optional field is absent and there is no FLEX_UPSTREAM_TARGET", async () => {
    await expect(
      createExecutor(
        gatewayWith([], { target: fromSecret("apiUrl", { optional: true }) }),
        { secret: emptySecret() },
      ),
    ).rejects.toThrow(
      'Gateway "x" has no upstream: set FLEX_UPSTREAM_TARGET, or name the secret field that holds it as the driver\'s target',
    );
  });

  it("refuses an address from the secret as FLEX_UPSTREAM_TARGET's is refused, never quoting it", async () => {
    const err = await rejection(
      createExecutor(gatewayWith([], { target: API_URL }), {
        secret: fakeSecret({ apiUrl: "http://SYNTHETIC.test" }).provider,
      }),
    );
    expect(err.message).toBe(
      'Secret field "apiUrl" must use https; http is accepted only for a loopback host',
    );

    const scheme = await rejection(
      createExecutor(gatewayWith([], { target: API_URL }), {
        secret: fakeSecret({ apiUrl: "ftp://SYNTHETIC.test" }).provider,
      }),
    );
    expect(scheme.message).toBe('Secret field "apiUrl" must use http or https');
  });

  it("refuses a target that is not a secret field", async () => {
    await expect(
      createExecutor(
        gatewayWith([], {
          target: "https://SYNTHETIC.test" as unknown as SecretField,
        }),
        { target: TARGET, secret: emptySecret() },
      ),
    ).rejects.toThrow(
      /driver target must name the secret field that holds it, with fromSecret/,
    );
  });
});

describe("a refusal of the gateway's credentials", () => {
  // The upstream answers each request in turn from the list, repeating the last.
  function answering(...statuses: number[]) {
    let index = 0;
    return fakeFetch(() => {
      const status = statuses[Math.min(index, statuses.length - 1)] ?? 200;
      index += 1;
      return json(status, { id: "u1" });
    });
  }

  it.each([401, 403])(
    "reads the secret again from the store and sends a GET once more after a %i",
    async (status) => {
      const ff = answering(status, 200);
      const secret = fakeSecret({ token: "before-rotation" });
      const execute = await buildExecutor(
        gatewayWith([TOKEN]),
        { target: TARGET, secret: secret.provider },
        { fetch: ff.fetch },
      );
      // Rotated at the store; what the gateway last read is the old value.
      secret.rotate({ token: "after-rotation" });

      const ctx = passthroughContext();
      await expect(execute(ctx, "op", {})).resolves.toMatchObject({
        outcome: "ok",
      });
      expect(ff.calls).toHaveLength(2);
      expect(secret.freshReads()).toBe(1);
      // One attempt, sent again, whose answer is the second.
      expect(ctx.attempts).toBe(1);
      expect(ctx.refusals).toBe(1);
      expect(ctx.replays).toBe(1);
      expect(ctx.answers).toEqual([{ outcome: "ok" }]);
      expect(ctx.logged).toEqual([
        {
          level: "info",
          message:
            "The upstream refused the gateway's credentials; the secret is read again and the request sent once more",
          fields: { status },
        },
      ]);
      expect(headerOf(ff.calls[1], "authorization")).toBe("after-rotation");
    },
  );

  it.each(["POST", "PUT", "PATCH", "DELETE"] as const)(
    "never sends a %s twice, but reads the secret again for the next request",
    async (method) => {
      // The upstream may have acted before it refused: a status is whatever the service behind
      // an API Gateway chose to answer with.
      const ff = answering(403, 200);
      const secret = fakeSecret({ token: "before-rotation" });
      const execute = await buildExecutor(
        defineGateway({
          id: "x",
          driver: openapiRest({ spec: SPEC, auth: [TOKEN] }),
          operations: { op: { upstream: `${method} /x` } },
        }),
        { target: TARGET, secret: secret.provider },
        { fetch: ff.fetch },
      );
      secret.rotate({ token: "after-rotation" });

      const ctx = passthroughContext();
      await expect(execute(ctx, "op", {})).rejects.toMatchObject({
        code: "UPSTREAM_REJECTED",
      });
      expect(ff.calls).toHaveLength(1);
      expect(secret.freshReads()).toBe(1);
      expect(ctx.refusals).toBe(1);
      expect(ctx.replays).toBe(0);
      expect(ctx.answers).toEqual([{ code: "UPSTREAM_REJECTED" }]);
      expect(ctx.logged).toEqual([
        {
          level: "info",
          message:
            "The upstream refused the gateway's credentials; the secret is read again for the next request, and this one is not sent again",
          fields: { status: 403 },
        },
      ]);

      await execute(passthroughContext(), "op", {});
      expect(headerOf(ff.calls[1], "authorization")).toBe("after-rotation");
    },
  );

  it("keeps the refusal of a POST as its answer when the secret cannot be read again", async () => {
    const secret = fakeSecret({ token: "tok" });
    // The store becomes unreadable between the request and the read the refusal prompts.
    const ff = fakeFetch(() => {
      secret.fail(new Error("SYNTHETIC store unavailable"));
      return json(401, {});
    });
    let dropped = 0;
    const holding = defineAuth({
      headers: ["x-held"],
      fields: [],
      create: () => ({
        headers: () => Promise.resolve({ "x-held": "held" }),
        refused: () => {
          dropped += 1;
        },
      }),
    });
    const execute = await buildExecutor(
      defineGateway({
        id: "x",
        driver: openapiRest({ spec: SPEC, auth: [TOKEN, holding] }),
        operations: { op: { upstream: "POST /x" } },
      }),
      { target: TARGET, secret: secret.provider },
      { fetch: ff.fetch },
    );

    const ctx = passthroughContext();
    await expect(execute(ctx, "op", {})).rejects.toMatchObject({
      code: "UPSTREAM_REJECTED",
    });
    expect(ff.calls).toHaveLength(1);
    expect(dropped).toBe(1);
    expect(ctx.answers).toEqual([{ code: "UPSTREAM_REJECTED" }]);
    expect(ctx.logged.at(-1)).toEqual({
      level: "warn",
      message:
        "The gateway secret could not be read again after the refusal; the refusal is the result",
      fields: { reason: 'Gateway "x" secret retrieval failed' },
    });
    expect(JSON.stringify(ctx.logged)).not.toContain("SYNTHETIC");
  });

  it("says why when the secret read again holds an invalid field, and never its value", async () => {
    const secret = fakeSecret({ token: "tok" });
    // Read without trouble after the refusal, but what the store now holds can't be sent as a
    // header.
    const ff = fakeFetch(() => {
      secret.rotate({ token: " SYNTHETIC " });
      return json(401, {});
    });
    const execute = await buildExecutor(
      defineGateway({
        id: "x",
        driver: openapiRest({ spec: SPEC, auth: [TOKEN] }),
        operations: { op: { upstream: "POST /x" } },
      }),
      { target: TARGET, secret: secret.provider },
      { fetch: ff.fetch },
    );
    const ctx = passthroughContext();
    await expect(execute(ctx, "op", {})).rejects.toMatchObject({
      code: "UPSTREAM_REJECTED",
    });
    expect(ctx.refusals).toBe(1);
    expect(ctx.logged.at(-1)).toEqual({
      level: "warn",
      message:
        "The gateway secret could not be read again after the refusal; the refusal is the result",
      fields: {
        reason:
          'Gateway "x" secret field "token" holds a character or a surrounding space it cannot be sent with',
      },
    });
    expect(JSON.stringify(ctx.logged)).not.toContain("SYNTHETIC");
  });

  it("takes a second refusal as the upstream's answer", async () => {
    const ff = answering(401, 401, 200);
    const execute = await buildExecutor(
      gatewayWith([TOKEN]),
      { target: TARGET, secret: fakeSecret({ token: "tok" }).provider },
      { fetch: ff.fetch },
    );

    const ctx = passthroughContext();
    await expect(execute(ctx, "op", {})).rejects.toMatchObject({
      code: "UPSTREAM_REJECTED",
    });
    expect(ff.calls).toHaveLength(2);
    expect(ctx.refusals).toBe(1);
    expect(ctx.replays).toBe(1);
    expect(ctx.answers).toEqual([{ code: "UPSTREAM_REJECTED" }]);
  });

  it("does not replay for a gateway that sends no credential", async () => {
    const ff = answering(401, 200);
    const secret = fakeSecret({});
    const execute = await buildExecutor(
      gatewayWith([]),
      { target: TARGET, secret: secret.provider },
      { fetch: ff.fetch },
    );

    await expect(execute(passthroughContext(), "op", {})).rejects.toMatchObject(
      { code: "UPSTREAM_REJECTED" },
    );
    expect(ff.calls).toHaveLength(1);
    expect(secret.freshReads()).toBe(0);
  });

  it("has every part drop what it holds before the replay", async () => {
    const ff = answering(401, 200);
    let dropped = 0;
    const holding = defineAuth({
      headers: ["x-held"],
      fields: [],
      create: () => ({
        headers: () => Promise.resolve({ "x-held": String(dropped) }),
        refused: () => {
          dropped += 1;
        },
      }),
    });
    const execute = await buildExecutor(
      gatewayWith([TOKEN, holding]),
      { target: TARGET, secret: fakeSecret({ token: "tok" }).provider },
      { fetch: ff.fetch },
    );

    await execute(passthroughContext(), "op", {});
    expect(ff.calls.map((c) => headerOf(c, "x-held"))).toEqual(["0", "1"]);
  });

  it("does not replay after an answer that is not a refusal", async () => {
    const ff = answering(500, 200);
    const execute = await buildExecutor(
      gatewayWith([TOKEN]),
      { target: TARGET, secret: fakeSecret({ token: "tok" }).provider },
      { fetch: ff.fetch },
    );

    await expect(execute(passthroughContext(), "op", {})).rejects.toMatchObject(
      { code: "UPSTREAM_ERROR" },
    );
    expect(ff.calls).toHaveLength(1);
  });
});

describe("secret rotation and refresh", () => {
  it("follows a rotated secret without recreating the executor", async () => {
    const ff = fakeFetch(() => json(200, {}));
    const secret = fakeSecret({ token: "first" });
    const execute = await buildExecutor(
      gatewayWith([TOKEN]),
      { target: TARGET, secret: secret.provider },
      { fetch: ff.fetch },
    );
    await execute(passthroughContext(), "op", {});
    secret.rotate({ token: "second" });
    await execute(passthroughContext(), "op", {});
    expect(ff.calls.map((c) => headerOf(c, "authorization"))).toEqual([
      "first",
      "second",
    ]);
    // One read at initialisation, then one per request: nothing is kept from an earlier read.
    expect(secret.reads()).toBe(3);
  });

  it("refuses an invalid replacement and never falls back to the previous token", async () => {
    const ff = fakeFetch(() => json(200, {}));
    const secret = fakeSecret({ token: "first" });
    const execute = await buildExecutor(
      gatewayWith([TOKEN]),
      { target: TARGET, secret: secret.provider },
      { fetch: ff.fetch },
    );
    secret.rotate({ token: "SYNTHETIC\n" });
    const err = await rejection(execute(passthroughContext(), "op", {}));
    expect(err).toMatchObject({
      code: "INTERNAL",
      message:
        'Gateway "x" secret field "token" holds a character or a surrounding space it cannot be sent with',
    });
    expect(ff.calls).toHaveLength(0);

    secret.rotate({ token: "third" });
    await execute(passthroughContext(), "op", {});
    expect(headerOf(ff.calls[0], "authorization")).toBe("third");
  });

  it("fails the operation when a refresh fails", async () => {
    const ff = fakeFetch(() => json(200, {}));
    const secret = fakeSecret({ token: "first" });
    const execute = await buildExecutor(
      gatewayWith([TOKEN]),
      { target: TARGET, secret: secret.provider },
      { fetch: ff.fetch },
    );
    secret.fail(
      new GatewayError("INTERNAL", "Failed to retrieve gateway secret"),
    );
    await expect(execute(passthroughContext(), "op", {})).rejects.toMatchObject(
      { code: "INTERNAL", message: "Failed to retrieve gateway secret" },
    );
    expect(ff.calls).toHaveLength(0);
  });

  it("sends the refreshed value once the runtime's cached secret has aged", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    // The runtime's provider as deployed, over an SDK client answered locally.
    const values = ['{"token":"first"}', '{"token":"second"}'];
    const send = vi
      .spyOn(SecretsManagerClient.prototype, "send")
      .mockImplementation((() =>
        Promise.resolve({ SecretString: values.shift() })) as never);
    try {
      const ff = fakeFetch(() => json(200, {}));
      const execute = await buildExecutor(
        gatewayWith([TOKEN]),
        { target: TARGET, secret: createSecretProvider(ARN, "eu-west-2") },
        { fetch: ff.fetch },
      );
      await execute(passthroughContext(), "op", {});
      vi.setSystemTime(299_000);
      await execute(passthroughContext(), "op", {});
      vi.setSystemTime(301_000);
      await execute(passthroughContext(), "op", {});
      expect(ff.calls.map((c) => headerOf(c, "authorization"))).toEqual([
        "first",
        "first",
        "second",
      ]);
      expect(send).toHaveBeenCalledTimes(2);
    } finally {
      send.mockRestore();
      vi.useRealTimers();
    }
  });
});

// A synthetic client-credentials flow: the secret holds the client and the token endpoint,
// the flow exchanges them for a bearer token, caches it until it expires, and shares one
// exchange between concurrent requests.
const CLIENT_ID = fromSecret("clientId");
const CLIENT_SECRET = fromSecret("clientSecret");
const TOKEN_URL_FIELD = fromSecret("tokenUrl");

function tokenExchange() {
  return defineAuth({
    headers: ["authorization"],
    fields: [CLIENT_ID, CLIENT_SECRET, TOKEN_URL_FIELD],
    create: ({ secret, transport }) => {
      interface Token {
        readonly value: string;
        readonly expiresAt: number;
      }
      let token: Token | undefined;
      let inflight: Promise<Token> | undefined;

      async function exchange(signal: AbortSignal): Promise<Token> {
        const values = await secret.get();
        const response = await transport.request(
          {
            method: "POST",
            url: values.get(TOKEN_URL_FIELD) ?? "",
            form: {
              grant_type: "client_credentials",
              client_id: values.get(CLIENT_ID) ?? "",
              client_secret: values.get(CLIENT_SECRET) ?? "",
            },
          },
          signal,
        );
        if (response.status !== 200) {
          throw new GatewayError(
            "UPSTREAM_REJECTED",
            `Token endpoint returned ${response.status}`,
          );
        }
        const body = response.json() as {
          access_token: string;
          expires_in: number;
        };
        return {
          value: body.access_token,
          expiresAt: Date.now() + body.expires_in * 1_000,
        };
      }

      return {
        async headers({ signal }) {
          if (token === undefined || token.expiresAt <= Date.now()) {
            inflight ??= exchange(signal).finally(() => {
              inflight = undefined;
            });
            token = await inflight;
          }
          return { authorization: `Bearer ${token.value}` };
        },
      };
    },
  });
}

describe("a custom token exchange", () => {
  const TOKEN_URL = "https://idp.test/oauth/token";
  const CLIENT = {
    clientId: "gateway",
    clientSecret: "SYNTHETIC_CLIENT_SECRET",
    tokenUrl: TOKEN_URL,
  };

  function idp(
    respondToken: () => Response | Promise<Response> = () =>
      json(200, { access_token: "T1", expires_in: 3600 }),
  ) {
    const ff = fakeFetch((req) =>
      req.url === TOKEN_URL ? respondToken() : json(200, {}),
    );
    const tokenCalls = () => ff.calls.filter((c) => c.url === TOKEN_URL);
    const opCalls = () => ff.calls.filter((c) => c.url !== TOKEN_URL);
    return { ff, tokenCalls, opCalls };
  }

  it("exchanges the secret for a token once and reuses it", async () => {
    const { ff, tokenCalls, opCalls } = idp();
    const execute = await buildExecutor(
      gatewayWith([tokenExchange()]),
      { target: TARGET, secret: fakeSecret(CLIENT).provider },
      { fetch: ff.fetch },
    );
    // Creating the executor validates the secret but exchanges nothing.
    expect(ff.calls).toHaveLength(0);

    await execute(passthroughContext(), "op", {});
    await execute(passthroughContext(), "op", {});
    expect(tokenCalls()).toHaveLength(1);
    expect(tokenCalls()[0]?.init.body).toBe(
      "grant_type=client_credentials&client_id=gateway&client_secret=SYNTHETIC_CLIENT_SECRET",
    );
    expect(opCalls().map((c) => headerOf(c, "authorization"))).toEqual([
      "Bearer T1",
      "Bearer T1",
    ]);
  });

  it("shares one exchange between concurrent requests", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started: () => void = () => undefined;
    // The endpoint answers to this test, so it reports the exchange rather than being polled for
    // it: nothing here waits on a request that was never made.
    const exchanging = new Promise<void>((resolve) => {
      started = resolve;
    });
    const { ff, tokenCalls, opCalls } = idp(async () => {
      started();
      await gate;
      return json(200, { access_token: "T1", expires_in: 3600 });
    });
    const execute = await buildExecutor(
      gatewayWith([tokenExchange()]),
      { target: TARGET, secret: fakeSecret(CLIENT).provider },
      { fetch: ff.fetch },
    );
    const requests = Promise.all([
      execute(passthroughContext(), "op", {}),
      execute(passthroughContext(), "op", {}),
    ]);
    await exchanging;
    expect(tokenCalls()).toHaveLength(1);
    release();
    await requests;
    expect(tokenCalls()).toHaveLength(1);
    expect(opCalls().map((c) => headerOf(c, "authorization"))).toEqual([
      "Bearer T1",
      "Bearer T1",
    ]);
  });

  it("exchanges again when the token expires", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    try {
      let issued = 0;
      const { ff, tokenCalls } = idp(() =>
        json(200, { access_token: `T${(issued += 1)}`, expires_in: 60 }),
      );
      const execute = await buildExecutor(
        gatewayWith([tokenExchange()]),
        { target: TARGET, secret: fakeSecret(CLIENT).provider },
        { fetch: ff.fetch },
      );
      await execute(passthroughContext(), "op", {});
      vi.setSystemTime(59_000);
      await execute(passthroughContext(), "op", {});
      expect(tokenCalls()).toHaveLength(1);
      vi.setSystemTime(60_000);
      await execute(passthroughContext(), "op", {});
      expect(tokenCalls()).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("surfaces a refused exchange without replaying anything", async () => {
    const { ff, tokenCalls, opCalls } = idp(() => json(401, {}));
    const execute = await buildExecutor(
      gatewayWith([tokenExchange()]),
      { target: TARGET, secret: fakeSecret(CLIENT).provider },
      { fetch: ff.fetch },
    );
    await expect(execute(passthroughContext(), "op", {})).rejects.toMatchObject(
      { code: "UPSTREAM_REJECTED", message: "Token endpoint returned 401" },
    );
    expect(tokenCalls()).toHaveLength(1);
    expect(opCalls()).toHaveLength(0);
  });

  it("reduces a failing token endpoint to a controlled diagnostic", async () => {
    const { ff, opCalls } = idp(() => {
      throw Object.assign(new Error("SYNTHETIC_CLIENT_SECRET leaked"), {
        name: "SYNTHETIC_NAME",
      });
    });
    const execute = await buildExecutor(
      gatewayWith([tokenExchange()]),
      { target: TARGET, secret: fakeSecret(CLIENT).provider },
      { fetch: ff.fetch },
    );
    const err = await rejection(execute(passthroughContext(), "op", {}));
    expect(err).toMatchObject({
      code: "UPSTREAM_ERROR",
      message: "Upstream request failed for an authentication request: Error",
    });
    expect(err.message).not.toContain("SYNTHETIC");
    expect(opCalls()).toHaveLength(0);
  });

  it("resolves a token path against the upstream target", async () => {
    const ff = fakeFetch((req) =>
      req.url === "https://api.test/v1/oauth/token"
        ? json(200, { access_token: "T1", expires_in: 3600 })
        : json(200, {}),
    );
    const execute = await buildExecutor(
      gatewayWith([tokenExchange()]),
      {
        target: "https://api.test/v1",
        secret: fakeSecret({ ...CLIENT, tokenUrl: "/oauth/token" }).provider,
      },
      { fetch: ff.fetch },
    );
    await execute(passthroughContext(), "op", {});
    expect(ff.calls.map((c) => c.url)).toEqual([
      "https://api.test/v1/oauth/token",
      "https://api.test/v1/x",
    ]);
  });
});

describe("execute", () => {
  async function setup(respond: Parameters<typeof fakeFetch>[0]) {
    const ff = fakeFetch(respond);
    const execute = await buildExecutor(
      gateway,
      { target: "https://api.test/v1", secret: emptySecret() },
      { fetch: ff.fetch },
    );
    return { execute, ff };
  }

  // Preparation happens inside execute, so a refused value must fail the whole call without a
  // request going out. Checking prepare alone would not show that nothing was sent.
  it.each(["a/b", "..", "", "%2e", "x\ud800y", "x\u0000y", "x\u007fy"])(
    "rejects the path value %j before sending anything",
    async (userId) => {
      const { execute, ff } = await setup(() => json(200, { id: "u1" }));
      const err = await rejection(
        execute(passthroughContext(), "getUser", { userId }),
      );
      assert.instanceOf(err, GatewayError);
      expect(err.code).toBe("INTERNAL");
      expect(ff.calls).toHaveLength(0);
    },
  );

  it("runs the automatic mapping for an operation", async () => {
    const { execute, ff } = await setup(() => json(200, { id: "u1" }));
    const result = await execute(passthroughContext(), "getUser", {
      userId: "u1",
    });
    expect(result).toEqual({ outcome: "ok", data: { id: "u1" } });
    expect(ff.calls[0]?.url).toBe("https://api.test/v1/users/u1");
    expect(headerOf(ff.calls[0], "x-api-version")).toBe("2");
  });

  it("sends the payload as the body", async () => {
    const { execute, ff } = await setup(() => json(201, { id: "new" }));
    const result = await execute(passthroughContext(), "createUser", {
      payload: { email: "a@b.test" },
    });
    expect(result).toEqual({ outcome: "created", data: { id: "new" } });
    expect(ff.calls[0]?.init.body).toBe('{"email":"a@b.test"}');
  });

  it("dispatches to the operation's handler", async () => {
    const { execute, ff } = await setup(() => json(200, {}));
    const result = await execute(passthroughContext(), "custom", { id: "c1" });
    expect(result).toEqual({ outcome: "custom", data: { status: 200 } });
    expect(ff.calls[0]?.url).toBe("https://api.test/v1/custom/c1");
    expect(headerOf(ff.calls[0], "x-custom")).toBe("yes");
  });

  it("throws for an operation it was not built with", async () => {
    const { execute } = await setup(() => json(200, {}));
    await expect(execute(passthroughContext(), "unknown", {})).rejects.toThrow(
      /Unknown operation "unknown"/,
    );
  });

  it("uses the global fetch by default", async () => {
    const execute = await createExecutor(gatewayWith([]), {
      target: "http://127.0.0.1:1",
      secret: emptySecret(),
    });
    await expect(execute(passthroughContext(), "op", {})).rejects.toMatchObject(
      { code: "UPSTREAM_ERROR" },
    );
  });
});

describe("through the runtime handler", () => {
  let stdout: string[] = [];

  beforeEach(() => {
    stdout = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      stdout.push(typeof chunk === "string" ? chunk : String(chunk));
      return true;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const requireId: Validator = Object.assign(
    (data: unknown): data is { id: string } =>
      typeof data === "object" &&
      data !== null &&
      typeof (data as { id?: unknown }).id === "string",
    { errors: null },
  );

  const validators = {
    getUser: { input: accept, outcomes: { ok: requireId } },
    createUser: { input: accept, outcomes: { created: requireId } },
    custom: { input: accept, outcomes: { custom: accept } },
  };

  async function handlerWith(
    respond: Parameters<typeof fakeFetch>[0],
    options: {
      auth?: readonly OpenApiRestAuth[];
      secret?: SecretProvider;
      fetch?: typeof fetch;
      policy?: { upstreamTimeout?: string };
    } = {},
  ) {
    const config = {
      ...gateway,
      driver: openapiRest({
        spec: SPEC,
        auth: options.auth ?? [],
        headers: { "x-api-version": "2" },
      }),
      policy: { ...gateway.policy, ...options.policy },
    };
    const execute = await buildExecutor(
      config,
      { target: TARGET, secret: options.secret ?? emptySecret() },
      { fetch: options.fetch ?? fakeFetch(respond).fetch },
    );
    // The caller token's own tests are the runtime's; every call here is for one verified user.
    const handle = createHandler(config, {
      validators,
      execute,
      verifyCallerToken: () =>
        Promise.resolve({
          claims: {
            pairwiseId: "pairwise-id",
            service: "app",
            pushId: "push-id",
          },
          tokenId: "request-id",
          domain: "domain-a",
          mockGateways: [],
          mockAnswers: {},
        }),
      logger: createLogger(config.id, "development"),
    });
    return (event: unknown) =>
      handle(event, {
        deadline: { remainingMs: () => 5_000 },
        lambdaRequestId: "lambda-request-1",
        functionVersion: "7",
      });
  }

  const envelope = (operation: string, input: unknown) => ({
    operation,
    input,
    secure: { token: "a.caller.token" },
  });

  const never = () => new Promise<never>(() => undefined);

  // A 20ms budget nothing waits out: the invocation is started, the clock is moved through the
  // timeout, and the envelope it left with is what the case reads.
  const TIMEOUT_MS = 20;
  async function pastTheTimeout(response: Promise<unknown>): Promise<unknown> {
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS);
    return response;
  }

  it("returns a success envelope", async () => {
    const handle = await handlerWith(() => json(200, { id: "u1" }));
    await expect(
      handle(envelope("getUser", { userId: "u1" })),
    ).resolves.toEqual({ ok: true, outcome: "ok", data: { id: "u1" } });
  });

  it("returns the mapped error code for an upstream 404", async () => {
    const handle = await handlerWith(() => json(404, {}));
    await expect(
      handle(envelope("getUser", { userId: "secret-id" })),
    ).resolves.toEqual({ ok: false, error: { code: "NOT_FOUND" } });
    // The diagnostic names the template, never the resolved path.
    const logged = stdout.join("");
    expect(logged).toContain("(GET /users/{id})");
    expect(logged).not.toContain("secret-id");
  });

  it("fails outcome validation when the body does not match the schema", async () => {
    const handle = await handlerWith(() => json(200, { nope: true }));
    await expect(
      handle(envelope("getUser", { userId: "u1" })),
    ).resolves.toEqual({
      ok: false,
      error: { code: "UPSTREAM_CONTRACT_VIOLATION" },
    });
  });

  it("times out through the driver context", async () => {
    const handle = await handlerWith(() => json(200, {}), {
      fetch: (_input, init) =>
        new Promise((_, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError")),
          );
        }),
      policy: { upstreamTimeout: `${TIMEOUT_MS}ms` },
    });
    vi.useFakeTimers();
    await expect(
      pastTheTimeout(handle(envelope("getUser", { userId: "u1" }))),
    ).resolves.toEqual({ ok: false, error: { code: "UPSTREAM_TIMEOUT" } });
  });

  it("counts only the answer to a replay, as one attempt", async () => {
    let calls = 0;
    const handle = await handlerWith(
      () => {
        calls += 1;
        return calls === 1 ? json(401, {}) : json(200, { id: "u1" });
      },
      { auth: [TOKEN], secret: fakeSecret({ token: "tok" }).provider },
    );

    await expect(
      handle(envelope("getUser", { userId: "u1" })),
    ).resolves.toEqual({ ok: true, outcome: "ok", data: { id: "u1" } });
    expect(calls).toBe(2);
    const logged = stdout.join("");
    expect(logged).toContain('"signal":"upstream_success"');
    expect(logged).not.toContain("UPSTREAM_REJECTED");
  });

  it("bounds a refusal and its replay by one timeout", async () => {
    let calls = 0;
    const handle = await handlerWith(() => json(200, {}), {
      auth: [TOKEN],
      secret: fakeSecret({ token: "tok" }).provider,
      fetch: (_input, init) => {
        calls += 1;
        if (calls === 1) return Promise.resolve(json(401, {}));
        return new Promise((_, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError")),
          );
        });
      },
      policy: { upstreamTimeout: `${TIMEOUT_MS}ms` },
    });
    vi.useFakeTimers();
    await expect(
      pastTheTimeout(handle(envelope("getUser", { userId: "u1" }))),
    ).resolves.toEqual({ ok: false, error: { code: "UPSTREAM_TIMEOUT" } });
    expect(calls).toBe(2);
  });

  it("times out a secret refresh that never resolves", async () => {
    const secret = fakeSecret({ token: "tok" });
    const handle = await handlerWith(() => json(200, { id: "u1" }), {
      auth: [TOKEN],
      secret: secret.provider,
      policy: { upstreamTimeout: `${TIMEOUT_MS}ms` },
    });
    secret.provider.get = never;
    vi.useFakeTimers();
    await expect(
      pastTheTimeout(handle(envelope("getUser", { userId: "u1" }))),
    ).resolves.toEqual({ ok: false, error: { code: "UPSTREAM_TIMEOUT" } });
  });

  it("times out a token exchange that never answers", async () => {
    const handle = await handlerWith(
      (req) =>
        req.url === "https://idp.test/token"
          ? never()
          : json(200, { id: "u1" }),
      {
        auth: [tokenExchange()],
        secret: fakeSecret({
          clientId: "c",
          clientSecret: "SYNTHETIC",
          tokenUrl: "https://idp.test/token",
        }).provider,
        policy: { upstreamTimeout: `${TIMEOUT_MS}ms` },
      },
    );
    vi.useFakeTimers();
    await expect(
      pastTheTimeout(handle(envelope("getUser", { userId: "u1" }))),
    ).resolves.toEqual({ ok: false, error: { code: "UPSTREAM_TIMEOUT" } });
    expect(stdout.join("")).not.toContain("SYNTHETIC");
  });

  it("keeps a failing authentication flow out of the logs", async () => {
    const failing = defineAuth({
      headers: ["authorization"],
      fields: [],
      create: () => ({
        headers: () => {
          throw Object.assign(new Error("token=SYNTHETIC_MESSAGE"), {
            name: "SYNTHETIC_NAME_SECRET",
            request: { headers: { authorization: "SYNTHETIC_PROPERTY" } },
            cause: new Error("SYNTHETIC_CAUSE"),
          });
        },
      }),
    });
    const handle = await handlerWith(() => json(200, { id: "u1" }), {
      auth: [failing],
    });
    await expect(
      handle(envelope("getUser", { userId: "u1" })),
    ).resolves.toEqual({ ok: false, error: { code: "INTERNAL" } });
    const logged = stdout.join("");
    // pino escapes the quotes around the operation name in its JSON line.
    expect(logged).toContain("Authentication failed for operation");
    expect(logged).not.toMatch(/SYNTHETIC_/);
  });

  it("keeps an invalid replacement secret out of the logs", async () => {
    const secret = fakeSecret({ token: "tok" });
    const handle = await handlerWith(() => json(200, { id: "u1" }), {
      auth: [TOKEN],
      secret: secret.provider,
    });
    secret.rotate({ token: "SYNTHETIC_TOKEN\n" });
    await expect(
      handle(envelope("getUser", { userId: "u1" })),
    ).resolves.toEqual({ ok: false, error: { code: "INTERNAL" } });
    const logged = stdout.join("");
    expect(logged).toContain('field \\"token\\" holds a character');
    expect(logged).not.toContain("SYNTHETIC_TOKEN");
  });

  it("reports a failed refresh with the provider's diagnostic", async () => {
    const secret = fakeSecret({ token: "tok" });
    const handle = await handlerWith(() => json(200, { id: "u1" }), {
      auth: [TOKEN],
      secret: secret.provider,
    });
    secret.fail(
      new GatewayError("INTERNAL", "Failed to retrieve gateway secret"),
    );
    await expect(
      handle(envelope("getUser", { userId: "u1" })),
    ).resolves.toEqual({ ok: false, error: { code: "INTERNAL" } });
    expect(stdout.join("")).toContain("Failed to retrieve gateway secret");
  });

  it("keeps an unlisted transport error name and code out of the logs", async () => {
    const handle = await handlerWith(() => {
      throw Object.assign(new Error("SYNTHETIC_MESSAGE"), {
        name: "SYNTHETIC_NAME_SECRET",
        cause: Object.assign(new Error("x"), { code: "SYNTHETIC_CODE" }),
      });
    });
    await expect(
      handle(envelope("getUser", { userId: "u1" })),
    ).resolves.toEqual({ ok: false, error: { code: "UPSTREAM_ERROR" } });
    expect(stdout.join("")).not.toMatch(/SYNTHETIC_/);
  });

  it("keeps an invalid mapped header value out of the logs", async () => {
    const handle = await handlerWith(() => json(200, { id: "u1" }));
    await expect(
      handle(
        envelope("getUser", {
          userId: "u1",
          token: "SYNTHETIC_SECRET_123\ninvalid",
        }),
      ),
    ).resolves.toEqual({ ok: false, error: { code: "INTERNAL" } });
    const logged = stdout.join("");
    expect(logged).toContain("has an invalid value");
    expect(logged).not.toContain("SYNTHETIC_SECRET_123");
  });

  it("keeps the names of unmapped input fields out of the logs", async () => {
    const handle = await handlerWith(() => json(200, { id: "u1" }));
    await expect(
      handle(envelope("getUser", { userId: "u1", SYNTHETIC_FIELD: "x" })),
    ).resolves.toEqual({ ok: false, error: { code: "INTERNAL" } });
    const logged = stdout.join("");
    expect(logged).toContain("1 input field is not mapped");
    expect(logged).not.toContain("SYNTHETIC_FIELD");
  });

  it("keeps a traversal-shaped path value out of the logs", async () => {
    const handle = await handlerWith(() => json(200, { id: "u1" }));
    await expect(
      handle(envelope("getUser", { userId: "../../SYNTHETIC_ADMIN" })),
    ).resolves.toEqual({ ok: false, error: { code: "INTERNAL" } });
    expect(stdout.join("")).not.toContain("SYNTHETIC_ADMIN");
  });
});
