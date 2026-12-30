import type { Options } from "ajv";
import ajvModule from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";

import { UNEVALUATED_KEYWORDS } from "./schema-keywords.ts";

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
 * - a field is one the object has, not one it inherits;
 * - `unevaluatedProperties` and `unevaluatedItems` are refused, not applied.
 *
 * Every object a validator sees came from `JSON.parse`, which builds objects on
 * `Object.prototype`. So without own properties a schema reads `constructor`, `toString` and the
 * rest off the prototype: `{}` satisfies a required `constructor`, and `{}` fails an optional one
 * typed as a string, since the inherited function is what gets validated. Refusing `__proto__` in
 * a version does not reach this: the names are the prototype's own, and no schema has to mention
 * them for a caller to be held to what they hold.
 *
 * To apply the unevaluated keywords, Ajv's 2020 class writes code into every validator that
 * records which fields matched. That code looks names up in a plain object, so an inherited name
 * counts as matched, and it throws for some schemas that use neither keyword. The class always
 * turns it on, so it is turned off here before anything is compiled. The keywords are replaced
 * rather than only removed, because an Ajv that isn't strict ignores a keyword it doesn't know.
 */
export function schemaAjv(options: SchemaAjvOptions): SchemaAjv {
  const ajv = new Ajv2020({ ...options, ownProperties: true });
  ajv.opts.unevaluated = false;
  for (const keyword of UNEVALUATED_KEYWORDS) {
    ajv.removeKeyword(keyword);
    ajv.addKeyword({
      keyword,
      compile: () => {
        throw new Error(`"${keyword}" is not supported`);
      },
    });
  }
  addFormats(ajv, { mode: "full" });
  return ajv;
}
