import type { GatewaySchemas, JSONSchema } from "@repo/gateway-core";
import { sortedEntries } from "@repo/utils/sorted-entries";
import type { ValidateFunction } from "ajv";
import ajvModule from "ajv/dist/2020.js";
import standaloneModule from "ajv/dist/standalone/index.js";
import addFormatsModule from "ajv-formats";
import esbuild from "esbuild";

import { VALIDATORS_MODULE } from "./layout.ts";
import { assertIdentifier, formatSource, writeGenerated } from "./output.ts";

const Ajv2020 = ajvModule.default;
const addFormats = addFormatsModule.default;
const standaloneCode = standaloneModule.default;

// Resolved during bundling, never left in the emitted output.
const FORMATS_IMPORT =
  'import { fullFormats as formats } from "ajv-formats/dist/formats.js";\n';

// Bundle Ajv's formats and keyword helpers so emitted validators have no package imports or
// unresolved CommonJS requires. Resolve from codegen's dependencies, independent of the caller.
async function bundleModule(source: string): Promise<string> {
  const built = await esbuild.build({
    stdin: { contents: source, resolveDir: import.meta.dirname, loader: "js" },
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node26",
    write: false,
  });

  const output = built.outputFiles[0];
  if (!output) {
    throw new Error("esbuild produced no output when bundling validators");
  }
  return output.text;
}

// What generation produced, held before anything is written: a caller with a further check to
// make runs it between the two steps, and a schema that is not a schema is refused by the
// first, as itself, rather than reported as whatever that check makes of it.
export interface CompiledValidators {
  readonly schemas: GatewaySchemas;
  readonly exportNames: readonly string[];
  readonly code: string;
  // The same validators in this process, for checking data the gateway's own files hold, such as
  // its fixtures. Only for an outcome or a name the schemas declare.
  readonly outcome: (operation: string, outcome: string) => ValidateFunction;
  readonly meta: (name: string) => ValidateFunction;
}

// Each validator's name, from what it validates. An operation's and the metadata's are
// prefixed apart, so no name of one can be spelt by a name of the other.
const inputId = (operation: string): string => `op_${operation}_input`;
const outcomeId = (operation: string, outcome: string): string =>
  `op_${operation}_outcome_${outcome}`;
const metaId = (name: string): string => `meta_${name}`;

export function compileValidators(schemas: GatewaySchemas): CompiledValidators {
  const ajv = new Ajv2020({
    code: {
      source: true,
      esm: true,
      lines: true,
      formats: ajvModule._`formats`,
    },
    strict: true,
    // Ajv's one strict-mode check that refuses a valid 2020-12 schema: it wants a tuple's length
    // pinned, so `prefixItems` beside an `items` that types the rest, or without a `minItems`
    // requiring the elements it names, would fail generation. Both describe an array the
    // validators and the call contract handle, so only this check is off.
    strictTuples: false,
    // A field is a field the object has, not one it inherits. Every object a validator sees came
    // from `JSON.parse`, which builds objects on `Object.prototype`, so left off this reads
    // `constructor`, `toString` and the rest off the prototype: `{}` satisfies a required
    // `constructor`, and `{}` fails an optional one typed as a string, since the inherited
    // function is what gets validated. Refusing `__proto__` in a version does not reach this:
    // the names are the prototype's own and no schema has to mention them for a caller to be
    // held to what they hold.
    ownProperties: true,
    allErrors: false,
  });

  addFormats(ajv, { mode: "full" });

  const registered: { $id: string; context: string }[] = [];

  const register = (schema: JSONSchema, $id: string, context: string): void => {
    try {
      // $id is assigned from the map key, overwriting any $id in the source
      // schema. References between defs must therefore use the def's key.
      ajv.addSchema({ ...schema, $id });
    } catch (cause) {
      throw new Error(
        `Invalid schema for ${context}: ${(cause as Error).message}`,
        { cause },
      );
    }
    registered.push({ $id, context });
  };

  for (const [name, schema] of sortedEntries(schemas.defs ?? {})) {
    assertIdentifier(name, "Shared definition");
    register(schema, name, `shared definition "${name}"`);
  }

  const exportNames: string[] = [];

  for (const [opName, opSchemas] of sortedEntries(schemas.operations)) {
    assertIdentifier(opName, "Operation");

    register(
      opSchemas.input,
      inputId(opName),
      `input of operation "${opName}"`,
    );
    exportNames.push(inputId(opName));

    for (const [outcomeName, outcomeSchema] of sortedEntries(
      opSchemas.outcomes,
    )) {
      assertIdentifier(outcomeName, "Outcome");
      register(
        outcomeSchema,
        outcomeId(opName, outcomeName),
        `outcome "${outcomeName}" of operation "${opName}"`,
      );
      exportNames.push(outcomeId(opName, outcomeName));
    }
  }

  for (const [name, schema] of sortedEntries(schemas.meta ?? {})) {
    assertIdentifier(name, "Metadata");
    register(schema, metaId(name), `metadata "${name}"`);
    exportNames.push(metaId(name));
  }

  for (const { $id, context } of registered) {
    let validate;
    try {
      validate = ajv.getSchema($id);
    } catch (cause) {
      throw new Error(
        `Invalid schema for ${context}: ${(cause as Error).message}`,
        { cause },
      );
    }
    // An "$async" schema compiles to a validator that returns a promise. The dispatcher calls
    // validators synchronously and would read that promise as a value that passed, letting an
    // invalid request reach the upstream and an invalid response reach the caller, with the
    // rejection surfacing as an unhandled one. Nothing here can await it, so it is refused.
    // Ajv marks an asynchronous validator on the function; only that overload declares the
    // property, so its presence is what identifies one.
    if (validate !== undefined && "$async" in validate) {
      throw new Error(
        `Invalid schema for ${context}: "$async" is not supported, because validation is synchronous`,
      );
    }
  }

  const exportMap = Object.fromEntries(exportNames.map((id) => [id, id]));

  let code: string;
  try {
    code = standaloneCode(ajv, exportMap);
  } catch (cause) {
    throw new Error("Failed to generate standalone validator code", { cause });
  }

  // Every id was compiled above, so a missing one is a name the schemas do not declare.
  const compiledAs = (id: string): ValidateFunction => {
    const validate = ajv.getSchema(id);
    if (validate === undefined) throw new Error(`No validator named ${id}`);
    return validate;
  };

  return {
    schemas,
    exportNames,
    code,
    outcome: (operation, outcome) => compiledAs(outcomeId(operation, outcome)),
    meta: (name) => compiledAs(metaId(name)),
  };
}

export async function writeValidators(
  compiled: CompiledValidators,
  outDir: string,
): Promise<void> {
  const { schemas, exportNames, code } = compiled;

  // Not prettier-formatted: bundled output, and esbuild rejecting bad input is the same check.
  const schemasJs = await bundleModule(FORMATS_IMPORT + "\n" + code);

  const operationEntries = sortedEntries(schemas.operations)
    .map(([opName, opSchemas]) => {
      const outcomes = sortedEntries(opSchemas.outcomes)
        .map(([name]) => `${name}: ${outcomeId(opName, name)},`)
        .join("");

      return `${opName}: { input: ${inputId(opName)}, outcomes: { ${outcomes} } },`;
    })
    .join("");

  const metaEntries = sortedEntries(schemas.meta ?? {})
    .map(([name]) => `${name}: ${metaId(name)},`)
    .join("");

  const indexJs = await formatSource(
    [
      `import { ${exportNames.join(", ")} } from "./schemas.js";`,
      "",
      `export const validators = { ${operationEntries} };`,
      "",
      "// What the gateway may report beside a result; empty for one that reports nothing.",
      `export const meta = { ${metaEntries} };`,
    ].join("\n"),
    "babel",
  );

  await writeGenerated(outDir, "schemas.js", schemasJs);
  await writeGenerated(outDir, VALIDATORS_MODULE, indexJs);
}

// Both steps, for a caller with nothing to do between them.
export async function emitValidators(
  schemas: GatewaySchemas,
  outDir: string,
): Promise<void> {
  await writeValidators(compileValidators(schemas), outDir);
}
