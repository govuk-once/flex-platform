import { isRecord } from "@repo/utils/is-record";

// Where a JSON Schema holds other schemas, read the same way wherever a schema is walked: under a
// name of its own, in a list, or on its own. Comparing versions and deriving them both walk every
// one of these, so a keyword one of them missed would go unchecked.

export const SUBSCHEMA_MAPS: ReadonlySet<string> = new Set([
  "$defs",
  "dependentSchemas",
  "patternProperties",
  "properties",
]);

/**
 * Lists whose branches are read as a set: every one holds, one at least does, or exactly one
 * does, none of which depends on where a branch is written.
 */
export const COMPOSITION: ReadonlySet<string> = new Set([
  "allOf",
  "anyOf",
  "oneOf",
]);

/** `prefixItems` types the element at each place, so its order is what it says. */
export const SUBSCHEMA_LISTS: ReadonlySet<string> = new Set([
  ...COMPOSITION,
  "prefixItems",
]);

export const SUBSCHEMAS: ReadonlySet<string> = new Set([
  "additionalProperties",
  "contains",
  "else",
  "if",
  "items",
  "not",
  "propertyNames",
  "then",
  "unevaluatedItems",
  "unevaluatedProperties",
]);

/**
 * Keywords Ajv still applies that 2020-12 replaced, and that hold schemas none of the walks above
 * reach. A version may not use one: a definition it refers to would be compared as if it did not.
 */
export const UNREAD_KEYWORDS: ReadonlySet<string> = new Set(["dependencies"]);

/**
 * Keywords that change what a `$ref` around them names, or how the schema holding them is read.
 * Every walk, and a reviewer, takes a `$ref` as the name of a shared definition, where Ajv would
 * follow one of these to somewhere else. A gateway's schemas need none of them.
 */
const RESOLUTION_KEYWORDS: ReadonlySet<string> = new Set([
  "$anchor",
  "$defs",
  "$dynamicAnchor",
  "$dynamicRef",
  "$id",
  "$recursiveAnchor",
  "$recursiveRef",
  "$schema",
  "$vocabulary",
  "definitions",
]);

/**
 * Keywords whose effect depends on what the schemas around them matched. Schemas are compared one
 * at a time, which can't place such an effect, so no version holds one, and `schemaAjv` applies
 * neither.
 */
export const UNEVALUATED_KEYWORDS: ReadonlySet<string> = new Set([
  "unevaluatedItems",
  "unevaluatedProperties",
]);

/** What is wrong with one keyword of the schema at `where`, if it is one of either set. */
export function keywordProblem(key: string, where: string): string | undefined {
  if (RESOLUTION_KEYWORDS.has(key)) {
    return `${where} uses "${key}", which changes what a reference names or how a schema is read`;
  }
  if (UNEVALUATED_KEYWORDS.has(key)) {
    return `${where} uses "${key}", whose effect depends on what the schemas around it match`;
  }
  return undefined;
}

/**
 * The bounds that count matches rather than measure a value. With no `contains` to count they
 * constrain nothing.
 */
export const CONTAINS_BOUNDS: ReadonlySet<string> = new Set([
  "maxContains",
  "minContains",
]);

/**
 * The schemas one keyword holds, however it holds them. A keyword that holds none, or holds
 * something other than what its kind holds, gives none: `const`, `enum`, `default` and `examples`
 * hold values, and a value written as `{ "$ref": "Name" }` is that object, not a reference.
 */
export function subschemasIn(key: string, held: unknown): readonly unknown[] {
  if (SUBSCHEMA_MAPS.has(key) && isRecord(held)) return Object.values(held);
  if (SUBSCHEMA_LISTS.has(key) && Array.isArray(held)) return held;
  return SUBSCHEMAS.has(key) ? [held] : [];
}
