import { execFile as execFileCb } from "node:child_process";
import { mkdtemp, readdir, readFile, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import type { GatewaySchemas, Validator } from "@repo/gateway-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { compileValidators, emitValidators } from "./emit-validators.ts";

const schemas: GatewaySchemas = {
  meta: {
    requestId: { type: "string", format: "uuid" },
    remaining: { type: "integer", minimum: 0 },
  },
  defs: {
    UserRecord: {
      type: "object",
      properties: {
        id: { type: "string" },
        createdAt: { type: "string", format: "date-time" },
      },
      required: ["id"],
    },
  },
  operations: {
    createUser: {
      input: {
        type: "object",
        properties: { email: { type: "string" } },
        required: ["email"],
        additionalProperties: false,
      },
      outcomes: {
        created: { $ref: "UserRecord" },
      },
    },
    getIdentityExchange: {
      input: {
        type: "object",
        properties: { subjectId: { type: "string" } },
        required: ["subjectId"],
        additionalProperties: false,
      },
      outcomes: {
        record: {
          type: "object",
          properties: { linkedId: { type: "string" } },
          required: ["linkedId"],
        },
      },
    },

    // An array typed by position, with the rest typed by `items` and no length closing it.
    listPage: {
      input: {
        type: "object",
        properties: {
          page: {
            type: "array",
            prefixItems: [{ type: "number" }],
            items: { type: "string" },
            minItems: 1,
          },
          cursor: {
            type: "array",
            prefixItems: [{ type: "number" }, { type: "string" }],
          },
        },
        required: ["page"],
        additionalProperties: false,
      },
      outcomes: { page: { type: "object" } },
    },

    // Covers keyword and format validation, including the ucs2length runtime helper.
    searchRecords: {
      input: {
        type: "object",
        properties: {
          query: { type: "string", minLength: 2, maxLength: 64 },
          tags: { type: "array", items: { type: "string" }, uniqueItems: true },
          status: { enum: ["active", "archived"] },
          since: { type: "string", format: "date-time" },
        },
        required: ["query"],
        additionalProperties: false,
      },
      outcomes: {
        page: {
          type: "object",
          properties: {
            total: { type: "integer", minimum: 0 },
            ids: {
              type: "array",
              items: { type: "string", pattern: "^[a-z0-9-]+$" },
            },
          },
          required: ["total"],
        },
      },
    },
  },
};

interface IndexModule {
  validators: {
    createUser: { input: Validator; outcomes: { created: Validator } };
    listPage: { input: Validator; outcomes: { page: Validator } };
    getIdentityExchange: { input: Validator; outcomes: { record: Validator } };
    searchRecords: { input: Validator; outcomes: { page: Validator } };
  };
  meta: { requestId: Validator; remaining: Validator };
}

const execFile = promisify(execFileCb);

const OUTPUT_FILES = ["schemas.js", "index.js"];

let tmp: string;
let index: IndexModule;

beforeAll(async () => {
  tmp = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "emit-validators-")),
  );
  await emitValidators(schemas, tmp);
  index = (await import(
    pathToFileURL(path.join(tmp, "index.js")).href
  )) as IndexModule;
});

afterAll(async () => {
  await rm(tmp, { recursive: true, force: true });
});

describe("emitted files", () => {
  it("emits only JavaScript, no declarations", async () => {
    // Validator output is plain JavaScript; a declaration would reintroduce a package import.
    const files = await readdir(tmp);
    expect(files.toSorted()).toEqual(OUTPUT_FILES.toSorted());
  });

  it("inlines every dependency rather than importing it", async () => {
    // Grepping for `require(` is not the check: esbuild's own __require shim and an Ajv string
    // literal both match it. Assert on imports; the subprocess test proves the module loads.
    const source = await readFile(path.join(tmp, "schemas.js"), "utf-8");
    expect(source).not.toMatch(/from\s+"ajv/);
    expect(source).not.toMatch(/from\s+"\.\/formats\.js"/);
  });

  it("emits no package imports at all", async () => {
    // Generated validators must resolve independently of codegen's installed dependencies.
    for (const file of OUTPUT_FILES) {
      const source = await readFile(path.join(tmp, file), "utf-8");
      const bare = [
        ...source.matchAll(/^\s*(?:import|export)\b[^;]*?from\s+"([^"]+)"/gm),
      ]
        .map((m) => m[1])
        .filter((spec) => spec !== undefined && !spec.startsWith("."));

      expect(bare, `${file} imports packages: ${bare.join(", ")}`).toEqual([]);
    }
  });

  it("runs under plain node, outside any node_modules", async () => {
    // A plain Node subprocess checks module loading without Vitest's dependency resolution.
    const script = `
      const { validators } = await import(${JSON.stringify(pathToFileURL(path.join(tmp, "index.js")).href)});
      if (validators.createUser.input({ email: "a@b.com" }) !== true) throw new Error("valid input rejected");
      if (validators.createUser.input({}) !== false) throw new Error("invalid input accepted");
      if (validators.createUser.outcomes.created({ id: "1", createdAt: "nope" }) !== false) throw new Error("format not enforced");
      if (validators.searchRecords.input({ query: "abc" }) !== true) throw new Error("valid search rejected");
      if (validators.searchRecords.input({ query: "a" }) !== false) throw new Error("minLength not enforced (ucs2length helper missing)");
      if (validators.searchRecords.input({ query: "abc", tags: ["a", "a"] }) !== false) throw new Error("uniqueItems not enforced");
      console.log("ok");
    `;

    const { stdout } = await execFile(process.execPath, [
      "--input-type=module",
      "-e",
      script,
    ]);
    expect(stdout.trim()).toBe("ok");
  });

  it("carries a do-not-edit header on every file", async () => {
    for (const file of OUTPUT_FILES) {
      const source = await readFile(path.join(tmp, file), "utf-8");
      expect(source.startsWith("// GENERATED FILE.")).toBe(true);
    }
  });
});

describe("metadata validation", () => {
  it("exports a validator for each thing the gateway may report, by its name", () => {
    expect(Object.keys(index.meta).toSorted()).toEqual([
      "remaining",
      "requestId",
    ]);
    expect(index.meta.requestId("dbcf549a-43db-4b95-aea8-1e6b792397bb")).toBe(
      true,
    );
    expect(index.meta.requestId("not-a-uuid")).toBe(false);
    expect(index.meta.remaining(3)).toBe(true);
    expect(index.meta.remaining(-1)).toBe(false);
  });

  it("exports none for a gateway that reports nothing, so the entry point imports one either way", async () => {
    const dir = await realpath(
      await mkdtemp(path.join(os.tmpdir(), "no-meta-")),
    );
    try {
      await emitValidators(
        { operations: { ping: { input: {}, outcomes: { ok: {} } } } },
        dir,
      );
      const emitted = (await import(
        pathToFileURL(path.join(dir, "index.js")).href
      )) as { meta: object };
      expect(emitted.meta).toEqual({});
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses a name that cannot be an export", () => {
    expect(() =>
      compileValidators({
        meta: { "request-id": { type: "string" } },
        operations: { ping: { input: {}, outcomes: { ok: {} } } },
      }),
    ).toThrow(/Metadata "request-id" is not a valid JavaScript identifier/);
  });
});

describe("input validation", () => {
  it("accepts valid input", () => {
    expect(index.validators.createUser.input({ email: "a@b.com" })).toBe(true);
  });

  it("rejects a missing required field", () => {
    expect(index.validators.createUser.input({})).toBe(false);
    expect(index.validators.createUser.input.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ keyword: "required" }),
      ]),
    );
  });

  it("rejects additional properties", () => {
    expect(
      index.validators.createUser.input({ email: "a@b.com", extra: true }),
    ).toBe(false);
  });

  it("rejects a non-object", () => {
    expect(index.validators.createUser.input("nope")).toBe(false);
    expect(index.validators.createUser.input(null)).toBe(false);
  });

  it("validates the second operation independently", () => {
    expect(
      index.validators.getIdentityExchange.input({ subjectId: "abc" }),
    ).toBe(true);
    expect(index.validators.getIdentityExchange.input({})).toBe(false);
  });
});

describe("outcome validation", () => {
  it("resolves $ref to a shared definition", () => {
    expect(index.validators.createUser.outcomes.created({ id: "123" })).toBe(
      true,
    );
    expect(
      index.validators.createUser.outcomes.created({
        id: "123",
        createdAt: "2024-01-01T00:00:00Z",
      }),
    ).toBe(true);
  });

  it("rejects a missing required field through the $ref", () => {
    expect(index.validators.createUser.outcomes.created({})).toBe(false);
  });

  it("enforces format at runtime", () => {
    // Fails if code.formats is misbound: the validator would silently pass
    // anything, because the format lookup resolves to undefined.
    expect(
      index.validators.createUser.outcomes.created({
        id: "123",
        createdAt: "not-a-date",
      }),
    ).toBe(false);
  });

  it("validates the second operation's outcome", () => {
    expect(
      index.validators.getIdentityExchange.outcomes.record({
        linkedId: "xyz",
      }),
    ).toBe(true);
    expect(index.validators.getIdentityExchange.outcomes.record({})).toBe(
      false,
    );
  });
});

describe("keyword and format validation", () => {
  // Check validation results as well as module loading; minLength exercises a runtime helper.
  const input = (over: Record<string, unknown> = {}) =>
    index.validators.searchRecords.input({ query: "abc", ...over });

  it("enforces minLength and maxLength (ucs2length)", () => {
    expect(input({ query: "ab" })).toBe(true);
    expect(input({ query: "a" })).toBe(false);
    expect(input({ query: "x".repeat(64) })).toBe(true);
    expect(input({ query: "x".repeat(65) })).toBe(false);
  });

  it("counts surrogate pairs the way ucs2length does", () => {
    // "👍" is two UTF-16 code units but one character: a naive .length passes minLength: 2.
    expect(input({ query: "👍" })).toBe(false);
    expect(input({ query: "👍👍" })).toBe(true);
  });

  it("enforces uniqueItems for strings", () => {
    expect(input({ tags: ["a", "b"] })).toBe(true);
    expect(input({ tags: ["a", "a"] })).toBe(false);
  });

  it("enforces enum", () => {
    expect(input({ status: "active" })).toBe(true);
    expect(input({ status: "deleted" })).toBe(false);
  });

  it("enforces date-time format", () => {
    expect(input({ since: "2024-01-01T00:00:00Z" })).toBe(true);
    expect(input({ since: "2024-13-01T00:00:00Z" })).toBe(false);
  });

  it("enforces pattern and minimum on an outcome", () => {
    const page = index.validators.searchRecords.outcomes.page;
    expect(page({ total: 0, ids: ["ab-1"] })).toBe(true);
    expect(page({ total: -1 })).toBe(false);
    expect(page({ total: 1, ids: ["NOT LOWER"] })).toBe(false);
  });
});

describe("tuple validation", () => {
  // `prefixItems` types an array by position. Ajv's strict mode would refuse both of these for
  // leaving the length open, which is what a tuple with a typed tail is for.
  const input = (over: Record<string, unknown> = {}) =>
    index.validators.listPage.input({ page: [1], ...over });

  it("checks the element a prefix names", () => {
    expect(input()).toBe(true);
    expect(input({ page: [1, "a", "b"] })).toBe(true);
    expect(input({ page: ["a"] })).toBe(false);
    expect(input({ page: [1, 2] })).toBe(false);
    expect(input({ page: [] })).toBe(false);
  });

  it("leaves a named element the schema does not require", () => {
    expect(input({ cursor: [] })).toBe(true);
    expect(input({ cursor: [1] })).toBe(true);
    expect(input({ cursor: [1, "a"] })).toBe(true);
    expect(input({ cursor: ["a"] })).toBe(false);
  });
});

describe("barrel", () => {
  it("exposes every operation keyed by name", () => {
    expect(Object.keys(index.validators)).toEqual([
      "createUser",
      "getIdentityExchange",
      "listPage",
      "searchRecords",
    ]);
  });

  it("references the same function objects as the schemas module", async () => {
    const schemas = (await import(
      pathToFileURL(path.join(tmp, "schemas.js")).href
    )) as Record<string, Validator>;
    expect(index.validators.createUser.input).toBe(schemas.op_createUser_input);
  });
});

describe("validator names", () => {
  // Each schema admits one value and no other, so a validator wired to another's schema shows
  // rather than merely generating.
  const only = (value: string) => ({ const: value });

  it("keeps an operation's validators and the metadata's apart, whatever either is called", async () => {
    const named: GatewaySchemas = {
      // Metadata "input" beside an operation "meta": unprefixed, both would be "meta_input".
      meta: { input: only("meta-input") },
      operations: {
        meta: { input: only("meta-in"), outcomes: { ok: only("meta/ok") } },
      },
    };
    const dir = await realpath(
      await mkdtemp(path.join(os.tmpdir(), "emit-validators-names-")),
    );
    try {
      await emitValidators(named, dir);
      const emitted = (await import(
        pathToFileURL(path.join(dir, "index.js")).href
      )) as {
        validators: Record<
          string,
          { input: Validator; outcomes: Record<string, Validator> }
        >;
        meta: Record<string, Validator>;
      };

      const wired = (found: Validator | undefined, admits: unknown): boolean =>
        found?.(admits) === true && found(") not this one") === false;

      expect(wired(emitted.validators.meta?.input, "meta-in")).toBe(true);
      expect(wired(emitted.validators.meta?.outcomes.ok, "meta/ok")).toBe(true);
      expect(wired(emitted.meta.input, "meta-input")).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("refuses names that spell the same validator rather than wiring one to the other", () => {
    // An operation "a" with an outcome "b_outcome_c", and an operation "a_outcome_b" with an
    // outcome "c", both spell "op_a_outcome_b_outcome_c".
    expect(() =>
      compileValidators({
        operations: {
          a: { input: {}, outcomes: { b_outcome_c: {} } },
          a_outcome_b: { input: {}, outcomes: { c: {} } },
        },
      }),
    ).toThrow(
      /operation "a_outcome_b".*"op_a_outcome_b_outcome_c" already exists/,
    );
  });
});

describe("generation errors", () => {
  it("names the operation for an unknown keyword", async () => {
    const bad: GatewaySchemas = {
      operations: {
        broken: {
          input: {
            type: "object",
            properties: {},
            unknownKeyword: true,
          },
          outcomes: { ok: { type: "object" } },
        },
      },
    };

    // Strict-mode errors surface during compilation, not registration, so this
    // only names the operation if compilation is forced with context in hand.
    await expect(
      emitValidators(bad, path.join(tmp, "bad-keyword")),
    ).rejects.toThrow(/input of operation "broken"/);
  });

  it("names the outcome for an unknown format", async () => {
    const bad: GatewaySchemas = {
      operations: {
        broken: {
          input: { type: "object" },
          outcomes: {
            ok: { type: "object", properties: { x: { format: "nonsense" } } },
          },
        },
      },
    };

    await expect(
      emitValidators(bad, path.join(tmp, "bad-format")),
    ).rejects.toThrow(/outcome "ok" of operation "broken"/);
  });

  it("rejects an operation name that is not a valid identifier", async () => {
    const bad: GatewaySchemas = {
      operations: {
        "get-user": { input: { type: "object" }, outcomes: { ok: {} } },
      },
    };

    await expect(
      emitValidators(bad, path.join(tmp, "bad-name")),
    ).rejects.toThrow(/get-user/);
  });

  it("refuses a schema that validates asynchronously", async () => {
    // An "$async" validator returns a promise, which the dispatcher would read as a pass: the
    // request would reach the upstream and the rejection would surface as an unhandled one.
    const bad: GatewaySchemas = {
      operations: {
        broken: {
          input: {
            $async: true,
            type: "object",
            properties: { id: { type: "string" } },
            required: ["id"],
          },
          outcomes: { ok: { type: "object" } },
        },
      },
    };

    await expect(
      emitValidators(bad, path.join(tmp, "async-input")),
    ).rejects.toThrow(
      /input of operation "broken": "\$async" is not supported/,
    );
  });

  it("refuses an asynchronous outcome schema", async () => {
    const bad: GatewaySchemas = {
      operations: {
        broken: {
          input: { type: "object" },
          outcomes: { ok: { $async: true, type: "object" } },
        },
      },
    };

    await expect(
      emitValidators(bad, path.join(tmp, "async-outcome")),
    ).rejects.toThrow(/outcome "ok" of operation "broken"/);
  });

  it("rejects an unresolvable $ref", async () => {
    const bad: GatewaySchemas = {
      operations: {
        broken: {
          input: { type: "object" },
          outcomes: { ok: { $ref: "DoesNotExist" } },
        },
      },
    };

    await expect(
      emitValidators(bad, path.join(tmp, "bad-ref")),
    ).rejects.toThrow();
  });
});

// A field a schema names is a field of the object, never one it inherits. Every object reaching
// a validator came from `JSON.parse`, so it has `Object.prototype` behind it and its every
// member is there to be found under a name a schema happens to use.
describe("fields an object inherits rather than holds", () => {
  const inherited: GatewaySchemas = {
    // Each holds the object to one thing, so what a case proves is the one it names.
    operations: {
      demanding: {
        // Constrained by nothing, so what the case turns on is whether the field is there.
        input: {
          type: "object",
          properties: { constructor: {} },
          required: ["constructor"],
        },
        outcomes: { ok: { type: "object" } },
      },
      typing: {
        input: { type: "object" },
        outcomes: {
          ok: { type: "object", properties: { valueOf: { type: "string" } } },
        },
      },
    },
  };

  interface Naming {
    validators: {
      demanding: { input: Validator; outcomes: { ok: Validator } };
      typing: { input: Validator; outcomes: { ok: Validator } };
    };
  }
  let naming: Naming;
  // Parsed rather than written, which is how one reaches a validator and the only way an object
  // literal here would carry the prototype at all.
  const empty = (): unknown => JSON.parse("{}");

  beforeAll(async () => {
    const dir = path.join(tmp, "inherited");
    await emitValidators(inherited, dir);
    naming = (await import(
      pathToFileURL(path.join(dir, "index.js")).href
    )) as Naming;
  });

  it("does not take an inherited member for a required field that is there", () => {
    expect(naming.validators.demanding.input(empty())).toBe(false);
  });

  it("does not hold an inherited member to the schema for a field that is not", () => {
    expect(naming.validators.typing.outcomes.ok(empty())).toBe(true);
  });

  it("holds the field to its schema where the object does hold it", () => {
    expect(
      naming.validators.demanding.input(JSON.parse('{"constructor":1}')),
    ).toBe(true);
    expect(
      naming.validators.typing.outcomes.ok(JSON.parse('{"valueOf":1}')),
    ).toBe(false);
    expect(
      naming.validators.typing.outcomes.ok(JSON.parse('{"valueOf":"v"}')),
    ).toBe(true);
  });
});

describe("a pattern beside a condition", () => {
  it("is answered for whichever way the condition goes, with nothing tracked", async () => {
    const dir = path.join(tmp, "conditional");
    const conditional: GatewaySchemas = {
      operations: {
        op: {
          input: {
            type: "object",
            patternProperties: { "^x-": { type: "string" } },
            if: { properties: { kind: { const: "a" } } },
            then: { properties: { value: { type: "string", minLength: 1 } } },
          },
          outcomes: { ok: { type: "null" } },
        },
      },
    };
    await emitValidators(conditional, dir);
    const { validators } = (await import(
      pathToFileURL(path.join(dir, "index.js")).href
    )) as { validators: { op: { input: Validator } } };

    expect(validators.op.input({ kind: "b", "x-t": "ok" })).toBe(true);
    expect(validators.op.input({ kind: "b", "x-t": 1 })).toBe(false);
    expect(validators.op.input({ kind: "a", value: "" })).toBe(false);
    expect(await readFile(path.join(dir, "schemas.js"), "utf-8")).not.toContain(
      "evaluated",
    );
  });
});
