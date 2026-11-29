// What Lambda runs. Only the build bundles this module: it replaces JWKS_CONFIG with one
// environment's config.
import { awsPorts } from "./aws.ts";
import { createHandler } from "./handler.ts";
import type { JwksConfig } from "./types.ts";

declare const JWKS_CONFIG: JwksConfig;

export const handler = createHandler(
  awsPorts(JWKS_CONFIG, process.env.AWS_REGION ?? ""),
  () => new Date(),
);
