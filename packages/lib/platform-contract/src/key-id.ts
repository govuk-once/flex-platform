// A key's ID, as key rotation names every key it makes, of whatever kind: the UTC time the key was
// made, such as `20261106T120000Z`, so key IDs sort by age.
const KEY_ID = /^\d{8}T\d{6}Z$/;

/**
 * Whether a value has a key ID's form. A reader checks one a caller chose, such as a token's
 * `kid`, before looking it up.
 */
export function isKeyId(kid: string): boolean {
  return KEY_ID.test(kid);
}

/** The key ID for a key made at `at`. */
export function keyIdFor(at: Date): string {
  return at
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}/, "");
}
