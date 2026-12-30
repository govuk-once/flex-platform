import {
  assertGatewayId,
  type GatewaySchemas,
  type JSONSchema,
} from "@repo/gateway-core";
import { isRecord } from "@repo/utils/is-record";
import { sortedEntries } from "@repo/utils/sorted-entries";

import { docComment, documentationOf } from "./doc-comment.ts";
import { CONTRACT_MODULE } from "./layout.ts";
import { assertIdentifier, formatSource, writeGenerated } from "./output.ts";
import { type TypeContext, typeExpression } from "./schema-types.ts";

// What a schema was read for, added to whatever reading it threw: the translator is given one
// schema and knows nothing of the operation it belongs to, and the command prints a message and
// nothing else.
function typeOf(schema: JSONSchema, ctx: TypeContext, context: string): string {
  try {
    return typeExpression(schema, ctx);
  } catch (cause) {
    throw new Error(
      `Cannot describe ${context}: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
  }
}

// The call contract, as types only. A caller names an operation, builds its input and reads the
// response. The emitted module carries one import, a type import of "@repo/gateway-core" for the
// error codes, erased when the file compiles, so nothing here is imported at run time at all. That package depends only on @repo/utils, so naming an envelope costs a
// consumer neither the runtime nor the generator.
//
// It is a workspace package, so the import resolves only in this repository. A domain outside it
// installs the gateway's client package instead, whose declarations bundle these shapes in.

const preamble = (
  id: string,
) => `// The call contract for gateway ${JSON.stringify(id)}.
//
// Each operation takes one input object, as its schema describes it, less any field the gateway
// sets from the caller token. A response is an error envelope or a success carrying one of the
// operation's declared outcomes, so a switch over \`outcome\` is checked for exhaustiveness.`;

// Names TypeScript needs for itself: the utilities the generated declarations use, and the
// intrinsic types, which cannot be declared as an alias at all. A definition that took one of
// them would shadow it and the contract would not compile.
const TYPESCRIPT_NAMES = [
  "Record",
  "Readonly",
  "any",
  "bigint",
  "boolean",
  "never",
  "null",
  "number",
  "object",
  "string",
  "symbol",
  "undefined",
  "unknown",
  "void",
];

// What the contract imports and declares for itself. A shared definition or an operation that
// needs one of these names would emit a second declaration of it, so generation fails instead.
const GENERATED_NAMES = [
  "ErrorCode",
  "ErrorResponse",
  "ResponseMeta",
  "Operations",
  "OperationName",
  "OperationInput",
  "OperationResult",
  "OperationResponse",
  "GatewayRequest",
];

const META_ABOUT = [
  "What the gateway reports about an exchange beside its result, on a failure as on a success.",
  "Every part of it may be absent: a request that never reached the upstream has nothing to report.",
].join("\n");

const ERROR_ABOUT =
  "A failure: a code and nothing of what went wrong, which stays in the gateway's logs.";

function pascalCase(name: string): string {
  return name.charAt(0).toUpperCase() + name.slice(1);
}

// Every exported name, so a shared definition and an operation cannot claim the same one and
// leave the later declaration to win silently.
function claim(names: Map<string, string>, name: string, owner: string): void {
  const existing = names.get(name);
  if (existing !== undefined) {
    throw new Error(
      `${owner} and ${existing} both need the type name "${name}"; rename one of them.`,
    );
  }
  names.set(name, owner);
}

function outcomeUnion(
  operation: string,
  outcomes: Record<string, JSONSchema>,
  ctx: TypeContext,
): string {
  // What an outcome's schema says about itself describes the data it carries.
  const members = sortedEntries(outcomes).map(([name, schema]) => {
    const data = typeOf(
      schema,
      ctx,
      `outcome "${name}" of operation "${operation}"`,
    );
    return `{ readonly outcome: ${JSON.stringify(name)}; ${docComment(documentationOf(schema))}readonly data: ${data} }`;
  });
  // An operation with no outcomes is refused before this runs; `never` would silently stand in.
  return members.join(" | ");
}

// The input as a caller writes it: without a field the gateway sets from the caller token. Codegen
// has held each bound path to properties an object declares by name and requires, all the way
// down, so the field is taken out of the `properties` and `required` of the object that declares
// it. Anything else would leave the field in the contract, so it is refused. A parent left
// holding nothing a caller could send is taken out too, and the gateway creates it.
function withoutBound(
  schema: JSONSchema,
  path: string,
  segments: readonly string[],
): JSONSchema {
  const [segment, ...rest] = segments;
  const { properties, required } = schema;
  if (
    segment === undefined ||
    !isRecord(properties) ||
    !Object.hasOwn(properties, segment) ||
    !Array.isArray(required)
  ) {
    throw new Error(`Cannot leave bound field "${path}" out of the contract`);
  }
  if (rest.length === 0)
    return withoutField(schema, properties, required, segment);
  const property = properties[segment];
  if (!isRecord(property)) {
    throw new Error(`Cannot leave bound field "${path}" out of the contract`);
  }
  const left = withoutBound(property, path, rest);
  if (holdsNothing(left)) {
    return withoutField(schema, properties, required, segment);
  }
  return { ...schema, properties: { ...properties, [segment]: left } };
}

function withoutField(
  schema: JSONSchema,
  properties: Readonly<Record<string, unknown>>,
  required: readonly unknown[],
  field: string,
): JSONSchema {
  return {
    ...schema,
    properties: Object.fromEntries(
      Object.entries(properties).filter(([name]) => name !== field),
    ),
    required: required.filter((name) => name !== field),
  };
}

// Keywords that say nothing of what an object admits beyond its fields.
const SHAPELESS = new Set([
  "type",
  "properties",
  "required",
  "additionalProperties",
  "title",
  "description",
]);

// An object a caller can send nothing in: closed, naming no field, and with no other keyword that
// could admit one. Any keyword not known to be harmless keeps it, so a caller still sends it.
function holdsNothing(schema: JSONSchema): boolean {
  return (
    schema.type === "object" &&
    schema.additionalProperties === false &&
    isRecord(schema.properties) &&
    Object.keys(schema.properties).length === 0 &&
    Object.keys(schema).every((keyword) => SHAPELESS.has(keyword))
  );
}

function callerInput(
  input: JSONSchema,
  bound: readonly string[],
  operation: string,
): JSONSchema {
  try {
    return bound.reduce(
      (schema, path) => withoutBound(schema, path, path.split(".")),
      input,
    );
  } catch (cause) {
    throw new Error(
      `Cannot describe the input of operation "${operation}": ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
  }
}

// What the contract is told beyond the schemas, both from the configuration. An operation's
// description is written by whoever wrote the gateway; every other comment is a schema's own. An
// operation's bound fields are the paths of its secure bindings, which a caller never sends.
export interface ContractOptions {
  readonly descriptions?: Readonly<Record<string, string | undefined>>;
  readonly bound?: Readonly<Record<string, readonly string[]>>;
}

export async function emitContract(
  gatewayId: string,
  schemas: GatewaySchemas,
  clientDir: string,
  options: ContractOptions = {},
): Promise<void> {
  assertGatewayId(gatewayId);
  const claimed = new Map<string, string>([
    ...TYPESCRIPT_NAMES.map((name): [string, string] => [
      name,
      "TypeScript itself",
    ]),
    ...GENERATED_NAMES.map((name): [string, string] => [
      name,
      "the contract's own declarations",
    ]),
  ]);
  const defs = new Map<string, string>();
  const defEntries = sortedEntries(schemas.defs ?? {});

  for (const [name] of defEntries) {
    assertIdentifier(name, "Shared definition");
    claim(claimed, name, `shared definition "${name}"`);
    defs.set(name, name);
  }

  const ctx: TypeContext = { defs, schemas: new Map(defEntries) };
  const declarations: string[] = [];
  const operations: string[] = [];

  // What the gateway may report beside a result, every part of it optional: a request that
  // never reached the upstream has nothing to report. The shared envelope types take any name,
  // since they describe every gateway; a contract offers the names its own gateway declares and
  // no others, so `meta` is declared here rather than inherited from them.
  const metaEntries = sortedEntries(schemas.meta ?? {});
  const reports = metaEntries.length > 0;
  if (reports) {
    const members = metaEntries.map(([name, schema]) => {
      const type = typeOf(schema, ctx, `metadata "${name}"`);
      return `${docComment(documentationOf(schema))}readonly ${JSON.stringify(name)}?: ${type};`;
    });
    declarations.push(
      `${docComment({ description: META_ABOUT })}export type ResponseMeta = { ${members.join(" ")} };`,
    );
  }
  const META = reports ? "readonly meta?: ResponseMeta" : "";
  const SUCCESS = ["readonly ok: true", META].filter(Boolean).join("; ");
  declarations.push(
    `${docComment({ description: ERROR_ABOUT })}export type ErrorResponse = { ${["readonly ok: false", "readonly error: { readonly code: ErrorCode }", META].filter(Boolean).join("; ")} };`,
  );

  for (const [name, schema] of defEntries) {
    const type = typeOf(schema, ctx, `shared definition "${name}"`);
    declarations.push(
      `${docComment(documentationOf(schema))}export type ${name} = ${type};`,
    );
  }

  for (const [opName, opSchemas] of sortedEntries(schemas.operations)) {
    assertIdentifier(opName, "Operation");
    const base = pascalCase(opName);
    for (const suffix of ["Input", "Result", "Response"]) {
      claim(claimed, `${base}${suffix}`, `operation "${opName}"`);
    }

    // Own properties only: an operation named for something every object inherits has no
    // description because nobody gave it one.
    const described = Object.hasOwn(options.descriptions ?? {}, opName)
      ? options.descriptions?.[opName]
      : undefined;
    const about = docComment(
      described === undefined ? {} : { description: described },
    );

    const bound = Object.hasOwn(options.bound ?? {}, opName)
      ? (options.bound?.[opName] ?? [])
      : [];
    const input = typeOf(
      callerInput(opSchemas.input, bound, opName),
      ctx,
      `the input of operation "${opName}"`,
    );
    declarations.push(
      `${about}export type ${base}Input = ${input};`,
      `${about}export type ${base}Result = ${outcomeUnion(opName, opSchemas.outcomes, ctx)};`,
      `${about}export type ${base}Response = ErrorResponse | ({ ${SUCCESS} } & ${base}Result);`,
    );
    operations.push(
      `${about}readonly ${opName}: { readonly input: ${base}Input; readonly result: ${base}Result; readonly response: ${base}Response };`,
    );
  }

  const source = [
    preamble(gatewayId),
    `import type { ErrorCode } from "@repo/gateway-core";`,
    "",
    declarations.join("\n\n"),
    "",
    `export interface Operations { ${operations.join(" ")} }`,
    "",
    "export type OperationName = keyof Operations;",
    'export type OperationInput<TName extends OperationName> = Operations[TName]["input"];',
    'export type OperationResult<TName extends OperationName> = Operations[TName]["result"];',
    'export type OperationResponse<TName extends OperationName> = Operations[TName]["response"];',
    "",
    "// One call as the gateway receives it. `secure` carries the caller token, which the gateway",
    "// verifies, and whose claims set the fields an operation binds, which its input leaves out.",
    "export type GatewayRequest = {",
    "  readonly [TName in OperationName]: {",
    "    readonly operation: TName;",
    "    readonly input: OperationInput<TName>;",
    "    readonly secure: { readonly token: string };",
    "  };",
    "}[OperationName];",
  ].join("\n");

  await writeGenerated(
    clientDir,
    CONTRACT_MODULE,
    await formatSource(source, "typescript"),
  );
}
