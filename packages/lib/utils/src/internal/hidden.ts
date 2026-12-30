/**
 * The characters that show a reader nothing, or something other than themselves: control and format
 * characters, the line separators, every character Unicode has a renderer leave out (variation
 * selectors and the Hangul fillers among them), the blank braille pattern, and every space but the
 * ordinary one.
 */
export const HIDDEN =
  /[\p{Cc}\p{Cf}\u2028\u2029\p{Default_Ignorable_Code_Point}\u2800]|(?! )\p{Zs}/u;
