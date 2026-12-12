// The keys of every kind are made and kept in one region, nearest to most requests, where every
// copy of the edge reads them. What the tables there hold is `@repo/key-tables`.

/** Where the keys are made and kept, and key rotation runs. */
export const SIGNING_KEY_REGION = "eu-west-2";
