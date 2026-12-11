import type { Options } from "ajv";
import ajvModule from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";

const Ajv2020 = ajvModule.default;
const addFormats = addFormatsModule.default;

export type SchemaAjv = InstanceType<typeof Ajv2020>;

/** What a reader of schemas chooses for itself. What every reader shares is not here to choose. */
export type SchemaAjvOptions = Omit<Options, "ownProperties">;

/**
 * The Ajv every reader of a gateway's schemas is built from: the validators a gateway is
 * generated with, and the check of what an upstream's schema makes of one value. Two readers that
 * differed in any of this would give two answers for one schema, so none of it is a caller's to
 * set:
 *
 * - the 2020-12 dialect;
 * - every format, checked in full;
 * - a field is one the object has, not one it inherits.
 *
 * Every object a validator sees came from `JSON.parse`, which builds objects on
 * `Object.prototype`. So without own properties a schema reads `constructor`, `toString` and the
 * rest off the prototype: `{}` satisfies a required `constructor`, and `{}` fails an optional one
 * typed as a string, since the inherited function is what gets validated. Refusing `__proto__` in
 * a version does not reach this: the names are the prototype's own, and no schema has to mention
 * them for a caller to be held to what they hold.
 */
export function schemaAjv(options: SchemaAjvOptions): SchemaAjv {
  const ajv = new Ajv2020({ ...options, ownProperties: true });
  addFormats(ajv, { mode: "full" });
  return ajv;
}
