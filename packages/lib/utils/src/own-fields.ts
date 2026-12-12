import { isRecord } from "./is-record.ts";

// A value's own fields, if it is a plain object that names none but those allowed, and undefined
// otherwise. For a value from `JSON.parse`, whose prototype answers to names it never held: a
// reader takes each field from the map, which holds only what the object does.
export function ownFields(
  value: unknown,
  allowed: ReadonlySet<string>,
): ReadonlyMap<string, unknown> | undefined {
  if (!isRecord(value)) return undefined;
  const fields = new Map(Object.entries(value));
  if ([...fields.keys()].some((name) => !allowed.has(name))) return undefined;
  return fields;
}
