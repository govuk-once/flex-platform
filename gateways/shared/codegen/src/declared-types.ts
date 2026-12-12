import { asStringList } from "@repo/utils/as-string-list";

// The types a schema names, in the order written, or undefined when it names none and so admits
// any. Ajv reads OpenAPI's `nullable: true` beside a type as null being one of them, and validates
// null against it, so it is added here unless the schema already names it.
export function declaredTypes(
  schema: Readonly<Record<string, unknown>>,
): readonly string[] | undefined {
  const declared = asStringList(schema.type);
  if (declared === undefined) return undefined;
  return schema.nullable === true && !declared.includes("null")
    ? [...declared, "null"]
    : declared;
}
