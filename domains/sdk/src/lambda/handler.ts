// A domain's function, as the entry point `flex build` writes exports it. Everything that does
// not change between invocations is done as the function loads: the configuration checked and its
// routes compiled, the function's version read, and `console` replaced. Each invocation is
// translated for the app, which answers it and logs it.

import { createApp } from "../runtime/app.ts";
import { replaceConsole } from "../runtime/console.ts";
import type { DomainConfig } from "../types.ts";
import type { LambdaContext } from "./context.ts";
import { appContextFrom } from "./context.ts";
import type { ProxyEvent, ProxyResult } from "./event.ts";
import { appRequestFrom, proxyResultFrom } from "./event.ts";

export type LambdaHandler = (
  event: ProxyEvent,
  context: LambdaContext,
) => Promise<ProxyResult>;

/** The domain's function handler, answering every route the domain declares. */
export function createLambdaHandler(domain: DomainConfig): LambdaHandler {
  const app = createApp(domain, {
    functionVersion: process.env.AWS_LAMBDA_FUNCTION_VERSION,
  });

  replaceConsole(app.logger);

  return async (event, context) => {
    const response = await app.handle(
      () => appRequestFrom(event),
      appContextFrom(event, context),
    );

    return proxyResultFrom(response);
  };
}
