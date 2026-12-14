import { isBundleVersion } from "./is-bundle-version.ts";

/**
 * Below zero when `a` is the earlier bundle's version, above it when `a` is the later, and zero
 * when they are the same. Throws for a value that isn't a version.
 */
export function compareBundleVersions(a: string, b: string): number {
  const left = partsOf(a);
  const right = partsOf(b);
  for (const [index, part] of left.entries()) {
    const difference = part - (right[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

// By number, not as text, so 1.10.0 comes after 1.9.0.
function partsOf(version: string): readonly number[] {
  if (!isBundleVersion(version)) {
    throw new TypeError("The value isn't a bundle's version");
  }
  return version.split(".").map(Number);
}
