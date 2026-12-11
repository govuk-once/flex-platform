// A local server standing in for Secrets Manager, so the SDK's own retries run against a request
// that fails. Not a network call the runtime makes.
// eslint-disable-next-line no-restricted-imports
import http from "node:http";

import type {
  GetSecretValueCommandOutput,
  SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";
import {
  GetSecretValueCommand,
  PutSecretValueCommand,
} from "@aws-sdk/client-secrets-manager";
import { afterEach, assert, describe, expect, it, vi } from "vitest";

import { GatewayError } from "./errors.ts";
import type { LogSink } from "./logging.ts";
import {
  createSecretReader,
  createSecretsClient,
  createSecretWriter,
} from "./secret-store.ts";

const ARN = "arn:aws:secretsmanager:eu-west-2:123456789012:secret:dvla-AbCdEf";
const REGION = "eu-west-2";

const SILENT: LogSink = { info: () => undefined, warn: () => undefined };

function captureLog() {
  const lines: { level: string; fields: object; message: string }[] = [];
  const log: LogSink = {
    info: (fields, message) => lines.push({ level: "info", fields, message }),
    warn: (fields, message) => lines.push({ level: "warn", fields, message }),
  };
  return { log, lines };
}

type Command = GetSecretValueCommand | PutSecretValueCommand;

// A store that answers each command in turn, recording what it was sent. A write's value becomes
// what a later read returns.
function store(initial: unknown) {
  let secretString: string | undefined = JSON.stringify(initial);
  const sent: Command[] = [];
  const client = {
    send: vi.fn((command: Command) => {
      sent.push(command);
      if (command instanceof GetSecretValueCommand) {
        const output: Partial<GetSecretValueCommandOutput> =
          secretString === undefined ? {} : { SecretString: secretString };
        return Promise.resolve(output);
      }
      secretString = command.input.SecretString;
      return Promise.resolve({});
    }),
  };
  return { client: client as unknown as SecretsManagerClient, sent };
}

function written(sent: readonly Command[]): unknown {
  const put = sent.at(-1);
  assert.instanceOf(put, PutSecretValueCommand);
  const { SecretString } = put.input;
  assert.isDefined(SecretString);
  return JSON.parse(SecretString);
}

async function failure(promise: Promise<unknown>): Promise<GatewayError> {
  const err = await promise.then(
    () => new Error("did not reject"),
    (e: unknown) => e,
  );
  assert.instanceOf(err, GatewayError);
  return err;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("createSecretReader", () => {
  it("reads the whole secret from the store every time, by its ARN", async () => {
    const { client, sent } = store({ password: "SYNTHETIC_PASSWORD" });
    const reader = createSecretReader(ARN, client, SILENT);

    await expect(reader.read()).resolves.toEqual({
      password: "SYNTHETIC_PASSWORD",
    });
    await reader.read();

    expect(sent).toHaveLength(2);
    const [first] = sent;
    assert.instanceOf(first, GetSecretValueCommand);
    expect(first.input.SecretId).toBe(ARN);
  });

  it.each([
    ["an array", ["SYNTHETIC_PASSWORD"], /not an array/],
    ["a string", "SYNTHETIC_PASSWORD", /not a string/],
  ])(
    "refuses a secret that is %s without quoting it",
    async (_label, value, message) => {
      const err = await failure(
        createSecretReader(ARN, store(value).client, SILENT).read(),
      );
      expect(err.message).toMatch(message);
      expect(err.message).not.toContain("SYNTHETIC");
    },
  );

  it("refuses a secret with no string value", async () => {
    const { client } = store(undefined);
    const err = await failure(createSecretReader(ARN, client, SILENT).read());
    expect(err.message).toMatch(/has no value/);
  });

  it("refuses a secret that isn't JSON without quoting the parser", async () => {
    const client = {
      send: () => Promise.resolve({ SecretString: "SYNTHETIC_PASSWORD" }),
    } as unknown as SecretsManagerClient;
    const err = await failure(createSecretReader(ARN, client, SILENT).read());
    expect(err.message).toBe("Gateway secret is not JSON");
  });

  it("replaces the SDK's error with a fixed message", async () => {
    const client = {
      send: () => Promise.reject(new Error("SYNTHETIC_RESPONSE_BODY")),
    } as unknown as SecretsManagerClient;
    const err = await failure(createSecretReader(ARN, client, SILENT).read());
    expect(err.message).toBe("Failed to read the gateway secret");
  });
});

describe("createSecretWriter", () => {
  it("changes the fields it is given, keeps the rest and removes one given as undefined", async () => {
    const { client, sent } = store({
      apiKey: "SYNTHETIC_API_KEY",
      password: "SYNTHETIC_PASSWORD",
      pending: "SYNTHETIC_PENDING",
    });

    await createSecretWriter(ARN, client, SILENT).update({
      password: "SYNTHETIC_NEW_PASSWORD",
      pending: undefined,
      changedAt: "2026-12-04",
    });

    expect(sent).toHaveLength(2);
    expect(written(sent)).toEqual({
      apiKey: "SYNTHETIC_API_KEY",
      password: "SYNTHETIC_NEW_PASSWORD",
      changedAt: "2026-12-04",
    });
  });

  it("writes a field named __proto__ as a field, not a prototype", async () => {
    const { client, sent } = store({});
    await createSecretWriter(ARN, client, SILENT).update(
      JSON.parse('{"__proto__": "SYNTHETIC"}') as Record<string, unknown>,
    );
    expect(JSON.stringify(written(sent))).toBe('{"__proto__":"SYNTHETIC"}');
  });

  it("writes once per update, with a token of its own", async () => {
    const { client, sent } = store({});
    const writer = createSecretWriter(ARN, client, SILENT);
    await writer.update({ a: "SYNTHETIC" });
    await writer.update({ b: "SYNTHETIC" });

    const tokens = sent
      .filter((command) => command instanceof PutSecretValueCommand)
      .map((command) => command.input.ClientRequestToken);
    expect(tokens).toHaveLength(2);
    expect(tokens[0]).not.toBe(tokens[1]);
  });

  it("writes nothing when the read fails", async () => {
    const send = vi.fn(() => Promise.reject(new Error("SYNTHETIC")));
    const client = { send } as unknown as SecretsManagerClient;
    const err = await failure(
      createSecretWriter(ARN, client, SILENT).update({ a: 1 }),
    );
    expect(err.message).toBe("Failed to read the gateway secret");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("replaces the SDK's error on a write with a fixed message", async () => {
    const client = {
      send: (command: Command) =>
        command instanceof GetSecretValueCommand
          ? Promise.resolve({ SecretString: "{}" })
          : Promise.reject(new Error("SYNTHETIC_RESPONSE_BODY")),
    } as unknown as SecretsManagerClient;
    const err = await failure(
      createSecretWriter(ARN, client, SILENT).update({ a: 1 }),
    );
    expect(err.message).toBe("Failed to write the gateway secret");
  });

  it.each([
    ["nothing", undefined],
    ["an array", ["SYNTHETIC"]],
  ])("refuses changes given as %s, before reading", async (_label, changes) => {
    const { client, sent } = store({});
    const err = await failure(
      createSecretWriter(ARN, client, SILENT).update(changes as never),
    );
    expect(err.message).toBe(
      "A secret update takes an object of the fields to change",
    );
    expect(sent).toHaveLength(0);
  });

  it("refuses changes JSON can't hold, without writing", async () => {
    const { client, sent } = store({});
    const err = await failure(
      createSecretWriter(ARN, client, SILENT).update({ big: 1n }),
    );
    expect(err.message).toBe("Secret changes must be values JSON can hold");
    expect(sent).toHaveLength(1);
  });
});

describe("timing the store", () => {
  it("logs each read and write with how long it took, and nothing of the secret", async () => {
    const { client } = store({ password: "SYNTHETIC_PASSWORD" });
    const { log, lines } = captureLog();

    await createSecretWriter(ARN, client, log).update({
      password: "SYNTHETIC_NEW_PASSWORD",
    });

    expect(lines).toEqual([
      {
        level: "info",
        fields: {
          telemetry: {
            event: "gateway_schedule_secret_accessed",
            details: {
              action: "read",
              durationMs: expect.any(Number) as unknown,
            },
          },
        },
        message: "The gateway secret was read",
      },
      {
        level: "info",
        fields: {
          telemetry: {
            event: "gateway_schedule_secret_accessed",
            details: {
              action: "write",
              durationMs: expect.any(Number) as unknown,
            },
          },
        },
        message: "The gateway secret was written",
      },
    ]);
    expect(JSON.stringify(lines)).not.toContain("SYNTHETIC");
  });

  it.each([
    ["read", "The gateway secret could not be read"],
    ["write", "The gateway secret could not be written"],
  ] as const)(
    "logs a %s that failed by the error's name alone",
    async (action, message) => {
      class AccessDeniedException extends Error {
        override name = "AccessDeniedException";
      }
      const client = {
        send: (command: Command) =>
          action === "write" && command instanceof GetSecretValueCommand
            ? Promise.resolve({ SecretString: "{}" })
            : Promise.reject(new AccessDeniedException("SYNTHETIC_BODY")),
      } as unknown as SecretsManagerClient;
      const { log, lines } = captureLog();

      await failure(createSecretWriter(ARN, client, log).update({ a: 1 }));

      expect(lines.at(-1)).toEqual({
        level: "warn",
        fields: {
          telemetry: {
            event: "gateway_schedule_secret_accessed",
            details: {
              action,
              durationMs: expect.any(Number) as unknown,
              reason: "AccessDeniedException",
            },
          },
        },
        message,
      });
      expect(JSON.stringify(lines)).not.toContain("SYNTHETIC");
    },
  );

  it("fails no access for a log that throws", async () => {
    const { client } = store({ a: 1 });
    const log: LogSink = {
      info: () => {
        throw new Error("log failed");
      },
      warn: () => undefined,
    };

    await expect(createSecretReader(ARN, client, log).read()).resolves.toEqual({
      a: 1,
    });
  });
});

describe("createSecretsClient", () => {
  it("retries a write that fails with the same token, so the store takes it as one write", async () => {
    // The SDK's own HTTP handler and retries, against a local server that fails the first write.
    const tokens: unknown[] = [];
    const server = http.createServer((request, response) => {
      let body = "";
      request.on("data", (chunk: Buffer) => {
        body += chunk.toString();
      });
      request.on("end", () => {
        const target = request.headers["x-amz-target"];
        response.setHeader("content-type", "application/x-amz-json-1.1");
        if (target === "secretsmanager.GetSecretValue") {
          response.end(JSON.stringify({ SecretString: "{}" }));
          return;
        }
        tokens.push(
          (JSON.parse(body) as Record<string, unknown>).ClientRequestToken,
        );
        if (tokens.length === 1) {
          response.statusCode = 500;
          response.end(JSON.stringify({ __type: "InternalServiceError" }));
          return;
        }
        response.end(JSON.stringify({}));
      });
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const { port } = server.address() as { port: number };
    vi.stubEnv("AWS_ENDPOINT_URL_SECRETS_MANAGER", `http://127.0.0.1:${port}`);
    vi.stubEnv("AWS_ACCESS_KEY_ID", "AKIASYNTHETIC");
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "SYNTHETIC");
    try {
      await createSecretWriter(ARN, createSecretsClient(REGION), SILENT).update(
        {
          password: "SYNTHETIC_PASSWORD",
        },
      );
      expect(tokens).toHaveLength(2);
      expect(tokens[0]).toBeTypeOf("string");
      expect(tokens[1]).toBe(tokens[0]);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  });

  it("is built in the region it is given", async () => {
    await expect(createSecretsClient(REGION).config.region()).resolves.toBe(
      REGION,
    );
  });
});
