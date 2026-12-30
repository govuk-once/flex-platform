import type { DriverDefinition } from "@repo/gateway-config";
import type { GatewaySchemas } from "@repo/gateway-core";
import { describe, expect, it } from "vitest";

import { checkGateway, GatewayCheckError } from "./check-gateway.ts";
import type { AnyGatewayConfig } from "./load-config.ts";

const noExecutor = () =>
  Promise.reject(new Error("test driver has no executor"));

function gateway(
  operations: Record<string, Record<string, unknown>>,
  driver: Partial<DriverDefinition> = {},
): AnyGatewayConfig {
  return {
    id: "test",
    driver: {
      type: "stub",
      createExecutor: noExecutor,
      deriveSchemasModule: "file:///test-driver/derive.ts",
      ...driver,
    },
    operations,
  };
}

const schemas = (operations: Record<string, unknown>): GatewaySchemas =>
  ({ operations }) as GatewaySchemas;

const opSchemas = {
  input: { type: "object" },
  outcomes: { ok: { type: "object" } },
};

function problemsOf(call: () => void): readonly string[] {
  try {
    call();
  } catch (error: unknown) {
    if (error instanceof GatewayCheckError) return error.problems;
    throw error;
  }
  return [];
}

describe("checkGateway", () => {
  it("accepts a configuration whose schemas match", () => {
    expect(() =>
      checkGateway(gateway({ ping: {} }), schemas({ ping: opSchemas })),
    ).not.toThrow();
  });

  it("names every problem in one message", () => {
    const error = problemsOf(() =>
      checkGateway(gateway({ ping: {} }), schemas({ pong: opSchemas })),
    );

    expect(error).toEqual([
      'operation "ping" has no schemas',
      'schemas declare operation "pong", which the configuration does not',
    ]);
  });

  it("reports a gateway with no operations", () => {
    expect(problemsOf(() => checkGateway(gateway({}), schemas({})))).toEqual([
      "the configuration declares no operations",
    ]);
  });

  it("reports an operation with no input schema or no outcomes", () => {
    const problems = problemsOf(() =>
      checkGateway(gateway({ ping: {} }), schemas({ ping: { outcomes: {} } })),
    );

    expect(problems).toEqual([
      'operation "ping" has no input schema',
      'operation "ping" declares no outcomes',
    ]);
    // Left out rather than empty, as untyped schemas can.
    expect(
      problemsOf(() =>
        checkGateway(
          gateway({ ping: {} }),
          schemas({ ping: { input: { type: "object" } } }),
        ),
      ),
    ).toEqual(['operation "ping" declares no outcomes']);
  });

  it.each([undefined, "derives", "https://upstream.test/derive.js"])(
    "reports a driver that gives %j as the module that derives its schemas",
    (location) => {
      const driver = {
        deriveSchemasModule: location,
      } as unknown as Partial<DriverDefinition>;

      expect(
        problemsOf(() =>
          checkGateway(
            gateway({ ping: {} }, driver),
            schemas({ ping: opSchemas }),
          ),
        ),
      ).toEqual([
        'driver "stub" must give deriveSchemasModule, the file: URL of the module that derives its schemas',
      ]);
    },
  );

  it("does not mistake an inherited member for a declared operation", () => {
    // A plain lookup of "hasOwnProperty" finds Object.prototype's, so the missing schemas would
    // pass unnoticed. The check reads own properties only.
    expect(
      problemsOf(() =>
        checkGateway(gateway({ hasOwnProperty: {} }), schemas({})),
      ),
    ).toEqual(['operation "hasOwnProperty" has no schemas']);
  });

  it("holds what is reported beside a result to one scalar type", () => {
    const reporting = (meta: Record<string, unknown>): GatewaySchemas =>
      ({ meta, operations: { ping: opSchemas } }) as GatewaySchemas;

    expect(
      problemsOf(() => {
        checkGateway(
          gateway({ ping: {} }),
          reporting({
            requestId: { type: "string" },
            remaining: { type: "integer" },
            flagged: { type: "boolean" },
          }),
        );
      }),
    ).toEqual([]);
    expect(
      problemsOf(() => {
        checkGateway(
          gateway({ ping: {} }),
          reporting({
            trace: { type: "object" },
            either: { type: ["string", "null"] },
            untyped: {},
          }),
        );
      }),
    ).toEqual([
      'metadata "trace" must declare one type, of string, number, integer, boolean',
      'metadata "either" must declare one type, of string, number, integer, boolean',
      'metadata "untyped" must declare one type, of string, number, integer, boolean',
    ]);
  });

  it("surfaces the driver's own findings", () => {
    const problems = problemsOf(() =>
      checkGateway(
        gateway({ ping: {} }, { checkSchemas: () => ["the driver disagrees"] }),
        schemas({ ping: opSchemas }),
      ),
    );

    expect(problems).toEqual(["the driver disagrees"]);
  });

  it("passes the configuration and schemas to the driver", () => {
    const seen: unknown[] = [];
    const config = gateway(
      { ping: {} },
      {
        checkSchemas: (...args) => {
          seen.push(...args);
          return [];
        },
      },
    );
    const gatewaySchemas = schemas({ ping: opSchemas });

    checkGateway(config, gatewaySchemas);

    expect(seen).toEqual([config, gatewaySchemas]);
  });

  it("refuses a driver that answers with something other than a list", () => {
    expect(() =>
      checkGateway(
        gateway(
          { ping: {} },
          {
            checkSchemas: () => "nope" as unknown as readonly string[],
          },
        ),
        schemas({ ping: opSchemas }),
      ),
    ).toThrow(/must return an array/);
  });

  it.each(["", "UDP", "udp gateway", 'udp"; */', "-udp", "udp-"])(
    "refuses the gateway id %j, which names its function and is written into generated code",
    (id) => {
      expect(
        problemsOf(() =>
          checkGateway(
            { ...gateway({ getUser: {} }), id },
            schemas({ getUser: opSchemas }),
          ),
        ),
      ).toEqual([
        `The gateway id ${JSON.stringify(id)} must be 1 to 32 lowercase letters, digits and hyphens, starting with a letter and not ending with a hyphen.`,
      ]);
    },
  );

  it.each([
    ["then", "its client would be taken for a promise"],
    ["toJSON", "writing its client as JSON would call it"],
    ["toString", "writing its client as text would call it"],
    ["valueOf", "converting its client to a value would call it"],
    ["constructor", "it would be taken for what made its client"],
  ])("refuses an operation named %s", (name, reason) => {
    expect(
      problemsOf(() =>
        checkGateway(
          gateway({ getUser: {}, [name]: {} }),
          schemas({ getUser: opSchemas, [name]: opSchemas }),
        ),
      ),
    ).toEqual([`an operation cannot be named "${name}": ${reason}`]);
  });

  it("reports a schedule's problems beside every other", () => {
    const config = {
      ...gateway({ ping: {} }),
      schedules: {
        tidy: {
          description: "Tidies up",
          schedule: "rate(1 day)",
          run: () => Promise.resolve(),
        },
      },
    } as unknown as AnyGatewayConfig;

    expect(
      problemsOf(() => checkGateway(config, schemas({ pong: opSchemas }))),
    ).toEqual([
      'operation "ping" has no schemas',
      'schemas declare operation "pong", which the configuration does not',
      'schedule "tidy" runs at "rate(1 day)", which is not accepted: it must be cron(minutes hours day-of-month month day-of-week year): rate(...) and at(...) are not accepted',
    ]);
  });

  it("refuses a character that does not display in any of the configuration's descriptions", () => {
    const config = (description: string) =>
      ({
        ...gateway({ ping: { description } }),
        description,
        schedules: {
          tidy: {
            description,
            schedule: "cron(0 3 * * ? *)",
            run: () => Promise.resolve(),
          },
        },
      }) as unknown as AnyGatewayConfig;
    const problems = (description: string) =>
      problemsOf(() =>
        checkGateway(config(description), schemas({ ping: opSchemas })),
      );
    const why =
      "has a description that holds a character that does not display (U+202E)";

    expect(problems("Reads\u202E a record")).toEqual(
      expect.arrayContaining([
        `the configuration ${why}`,
        `operation "ping" ${why}`,
        `schedule "tidy" ${why}`,
      ]),
    );
    expect(problems("Reads\u00A0a\nrecord").join("\n")).not.toContain(
      "does not display",
    );
  });

  it("puts the gateway id and every problem in the message", () => {
    expect(() => checkGateway(gateway({}), schemas({}))).toThrow(
      /Gateway "test" configuration and schemas do not agree:\n {2}- the configuration declares no operations/,
    );
  });

  describe("secure bindings", () => {
    const bound = {
      input: {
        type: "object",
        required: ["userId", "payload"],
        properties: {
          userId: { type: "string" },
          optional: { type: "string" },
          count: { type: "integer" },
          payload: {
            type: "object",
            required: ["appId"],
            properties: { appId: { type: "string" } },
          },
          referenced: { $ref: "#/$defs/id" },
        },
      },
      outcomes: { ok: { type: "object" } },
    };

    const check = (secure: Record<string, string>) =>
      problemsOf(() =>
        checkGateway(gateway({ ping: { secure } }), schemas({ ping: bound })),
      );

    it("accepts a binding of a required string field, nested or not, to a claim", () => {
      expect(
        check({ userId: "pairwiseId", "payload.appId": "pairwiseId" }),
      ).toEqual([]);
    });

    it.each([
      ["optional", "may be absent"],
      ["count", "isn't a string"],
      ["missing", "isn't declared"],
      ["payload.other", "isn't declared, nested"],
      ["referenced", "can't be placed"],
    ])("refuses a binding of %j, which %s", (path) => {
      expect(check({ [path]: "pairwiseId" })).toEqual([
        `operation "ping" binds "${path}", which its input schema doesn't declare as a required string`,
      ]);
    });

    it("refuses a binding to a claim no token carries", () => {
      expect(check({ userId: "sub" })).toEqual([
        'operation "ping" binds "userId" to "sub", which no caller token carries: pairwiseId, service, pushId',
      ]);
    });
  });
});
