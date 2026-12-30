/**
 * Whether any object in a value, however deep, holds a field of this name itself. For a value that
 * came from JSON, whose nesting its writer chose, so it is walked without recursion. Each object is
 * read once, so a value that refers to itself ends too.
 */
export function holdsKey(value: unknown, key: string): boolean {
  const seen = new Set<object>();
  const add = (held: unknown) => {
    if (typeof held === "object" && held !== null) seen.add(held);
  };
  add(value);
  // A set gives what is added while it is read, so this ends once nothing new is found.
  for (const held of seen) {
    if (Array.isArray(held)) {
      for (const item of held) add(item);
    } else {
      if (Object.hasOwn(held, key)) return true;
      for (const item of Object.values(held)) add(item);
    }
  }
  return false;
}
