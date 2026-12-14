// A gateway's client function, as a client package exports one, for the fixture domain to declare.
// Its client is what a handler is given; nothing in these tests calls it.

export interface StoreClient {
  readonly ping: () => Promise<string>;
}

export const createStoreClient = Object.assign(
  (): StoreClient => ({ ping: () => Promise.resolve("pong") }),
  { gatewayId: "store" } as const,
);
