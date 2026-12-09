import { isScalar } from "@repo/utils/is-scalar";

import type { CompiledPath } from "./field-path.ts";
import { resolvePath } from "./field-path.ts";
import type { LogSink } from "./logging.ts";

// Where a gateway's handler logs. The entry point passes pino's logger; a client package's
// in-process mock passes its own, so neither pino nor anything else here reaches it.
export interface GatewayLogger extends LogSink {
  error(fields: object, message: string): void;
  child(bindings: object): GatewayLogger;
  setBindings(bindings: object): void;
}

// Log scalar leaves only, so a newly nested field needs its own allowlist entry. Null is a leaf
// a caller can read as one, where a number JSON cannot write is not: `NaN` and the infinities
// reach a log as null, which reads as a field that was null rather than one that was not logged.
function isLoggable(value: unknown): boolean {
  return value === null || isScalar(value);
}

// Always an object, empty when nothing matched, so a response log always carries the key.
export function pickFields(
  data: unknown,
  paths: readonly CompiledPath[],
): Record<string, unknown> {
  const result: Record<string, unknown> = {};

  for (const path of paths) {
    const matches = resolvePath(data, path.segments).filter(isLoggable);
    if (matches.length === 0) continue;
    result[path.raw] = path.wildcard ? matches : matches[0];
  }

  return result;
}
