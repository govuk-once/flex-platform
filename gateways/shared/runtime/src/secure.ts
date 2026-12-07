import {
  SECURE_CLAIMS,
  type SecureClaim,
  type SecureClaims,
} from "@repo/gateway-core";

import { GatewayError } from "./errors.ts";
import { compilePath } from "./field-path.ts";

export interface CompiledBinding {
  readonly inputPath: string;
  readonly segments: readonly string[];
  readonly claim: SecureClaim;
}

const CLAIMS: ReadonlySet<string> = new Set(SECURE_CLAIMS);

// No schema can declare a field of this name, since codegen refuses it in every version. So a
// binding to one is a configuration nothing checked, and would refuse every call.
const UNUSABLE_NAME = "__proto__";

export function compileBindings(
  secure: Readonly<Record<string, string>> | undefined,
): CompiledBinding[] {
  if (!secure) return [];

  return Object.entries(secure).map(([inputPath, claim]) => {
    const compiled = compilePath(inputPath);
    // A wildcard would bind many input values to one claim, which has no meaning.
    if (compiled.wildcard) {
      throw new TypeError(
        `Secure binding path must not contain a wildcard: ${JSON.stringify(inputPath)}`,
      );
    }
    if (compiled.segments.includes(UNUSABLE_NAME)) {
      throw new TypeError(
        `Secure binding path must not name "${UNUSABLE_NAME}": ${JSON.stringify(inputPath)}`,
      );
    }
    // The configuration's type holds it to a claim too, but a configuration written as plain
    // JavaScript, or cast, would otherwise bind to a value no token carries.
    if (!CLAIMS.has(claim)) {
      throw new TypeError(
        `Secure binding for "${inputPath}" must name a caller token claim: ${SECURE_CLAIMS.join(", ")}`,
      );
    }
    return {
      inputPath,
      segments: compiled.segments,
      claim: claim as SecureClaim,
    };
  });
}

// The input with each bound field set to its claim, from a verified caller token, so a caller
// never chooses who a call is for. The caller's input is left as it was: what changes is copied.
// A caller that sends a bound field is refused, since the call contract leaves it out. A parent
// on the path that is absent is created, since the contract leaves out one that would hold
// nothing else; one that holds other fields is required, so creating it lets nothing through. A
// parent that isn't an object is left alone, for input validation to refuse. Diagnostics name
// paths and claims only, never values.
export function fillSecureBindings(
  bindings: readonly CompiledBinding[],
  input: unknown,
  claims: SecureClaims,
): unknown {
  let filled = input;
  for (const binding of bindings) {
    filled = setAt(filled, binding, 0, claims[binding.claim]);
  }
  return filled;
}

function setAt(
  node: unknown,
  binding: CompiledBinding,
  depth: number,
  value: string,
): unknown {
  const segment = binding.segments[depth];
  if (
    segment === undefined ||
    node === null ||
    typeof node !== "object" ||
    Array.isArray(node)
  ) {
    return node;
  }
  const record = node as Readonly<Record<string, unknown>>;
  if (depth === binding.segments.length - 1) {
    if (Object.hasOwn(record, segment)) {
      throw new GatewayError(
        "INVALID_INPUT",
        `Input "${binding.inputPath}" is set from claim "${binding.claim}" by the gateway, and was sent`,
      );
    }
    // A computed key defines an own property, whatever its name.
    return { ...record, [segment]: value };
  }
  const parent = Object.hasOwn(record, segment) ? record[segment] : {};
  return {
    ...record,
    [segment]: setAt(parent, binding, depth + 1, value),
  };
}
