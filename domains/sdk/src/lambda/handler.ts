// A domain's function: `export const handler = createLambdaHandler(domain)`. Everything that does
// not change between invocations is done as the function loads: the configuration checked and its
// routes compiled, and `console` replaced. Each invocation is translated for the app, which answers
// it and logs it.

import { createApp } from "../runtime/app.ts";
import { replaceConsole } from "../runtime/console.ts";
import type { DefinedDomain } from "../types.ts";
import type { LambdaContext } from "./context.ts";
import { appContextFrom } from "./context.ts";
import type { ProxyEvent, ProxyResult } from "./event.ts";
import { appRequestFrom, proxyResultFrom } from "./event.ts";

export type LambdaHandler = (
  event: ProxyEvent,
  context: LambdaContext,
) => Promise<ProxyResult>;

/**
 * The domain's function handler, answering every route the domain declares. Only a domain
 * `defineDomain` returned is taken.
 */
export function createLambdaHandler(domain: DefinedDomain): LambdaHandler {
  const app = createApp(domain);

  replaceConsole(app.logger);

  return async (event, context) => {
    const response = await app.handle(
      () => appRequestFrom(event),
      appContextFrom(event, context),
    );

    return proxyResultFrom(response);
  };
}
