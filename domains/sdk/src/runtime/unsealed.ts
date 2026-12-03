// The value the Frontdoor unsealed for the domain, read from the header it sends it in: the value's
// bytes, as unpadded base64url. Only the Frontdoor sets the header, so one that isn't of that form
// is the platform's fault. The bytes are the external system's, so bytes that aren't UTF-8 are
// the request's mistake.

import { isCanonicalBase64url } from "@repo/cloudfront-js-utils/is-canonical-base64url";

export type UnsealedText =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly reason: "unreadable" | "not_text" };

const decoder = new TextDecoder("utf-8", { fatal: true });

export function unsealedText(header: string): UnsealedText {
  if (!isCanonicalBase64url(header)) return { ok: false, reason: "unreadable" };

  try {
    return { ok: true, text: decoder.decode(Buffer.from(header, "base64url")) };
  } catch {
    return { ok: false, reason: "not_text" };
  }
}
