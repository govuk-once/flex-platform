import { HIDDEN } from "./internal/hidden.ts";

/**
 * The first character of a text that does not display, or that reads as an ordinary space and isn't
 * one: what `printable` would write out. Tab and the line breaks are among them.
 */
export const hiddenCharacter = (text: string): string | undefined =>
  HIDDEN.exec(text)?.[0];
