/**
 * A character written as its code point, such as `U+001B`: uppercase hex, at least four digits.
 * An empty string gives `U+0000`.
 */
export const codePoint = (character: string): string =>
  `U+${(character.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}`;
