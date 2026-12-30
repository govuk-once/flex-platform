import { codePoint } from "@repo/utils/code-point";
import { hiddenCharacter } from "@repo/utils/hidden-character";

// What a description is laid out with.
const LAYOUT = /[\t\n\r]/gu;

// What prose is ordinarily typed with and a reader isn't misled by: a space of another width, or
// one no line breaks at, and the selectors that show a symbol as text or as an emoji.
const TYPOGRAPHY = /[\p{Zs}\uFE0E\uFE0F]/gu;

const named = (hidden: string | undefined): string | undefined =>
  hidden === undefined ? undefined : codePoint(hidden);

/**
 * The code point of the first character that does not display, in a name or in a value something is
 * checked against. Two that read alike must be alike, so only layout is let through.
 */
export const hiddenInName = (text: string): string | undefined =>
  named(hiddenCharacter(text.replaceAll(LAYOUT, "")));

/** The same for text a person reads and nothing is checked against, such as a description. */
export const hiddenInProse = (text: string): string | undefined =>
  named(
    hiddenCharacter(text.replaceAll(LAYOUT, "").replaceAll(TYPOGRAPHY, "")),
  );
