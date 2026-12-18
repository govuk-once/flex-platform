// A gateway's client function, as a client package exports one, for the fixture domain to declare.
// Its client is what a handler is given; nothing in these tests calls it. It loads its mock as a
// generated client package's does: through an import no bundler follows.

import type { createMockStoreClient } from "./store-mock.ts";

export interface StoreClient {
  readonly ping: () => Promise<string>;
}

const MOCK_MODULE = "./store-mock.ts";

export const createStoreClient = Object.assign(
  (): StoreClient => ({ ping: () => Promise.resolve("pong") }),
  {
    gatewayId: "store",
    mock: () =>
      import(MOCK_MODULE).then(
        (module: {
          readonly createMockStoreClient: typeof createMockStoreClient;
        }) => module.createMockStoreClient,
      ),
  } as const,
);
