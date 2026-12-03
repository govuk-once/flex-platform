// A stand-in for the job's token, in a token's three parts, holding the claims given. It is
// built here, so no source file holds anything in a real token's shape.
export function tokenWith(claims: unknown): string {
  return [
    "SYNTHETIC",
    Buffer.from(JSON.stringify(claims)).toString("base64url"),
    "SYNTHETIC",
  ].join(".");
}
