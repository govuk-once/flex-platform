// The store's mock, as a client package's mock entry exports one. Only `createStoreClient.mock`
// loads it, so a domain's function never holds it: its answer's name stands for it in a bundle.

import type { StoreClient } from "./store.ts";

export const createMockStoreClient = Object.assign(
  (): StoreClient => ({ ping: () => Promise.resolve("mock-pong") }),
  {
    gatewayId: "store",
    answers: { ping: ["NOT_FOUND", "mock-store-pong"] },
  } as const,
);
