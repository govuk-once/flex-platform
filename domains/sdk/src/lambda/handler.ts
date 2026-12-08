// A domain's function, as the entry point `flex build` writes exports it. Everything that does
// not change between invocations is done as the function loads: the configuration checked and its
// routes compiled, the environment and the function's and SDK's versions read, and `console`
// replaced. The function has loaded once that is done. Each invocation is translated for the app,
// which answers it and logs it.

import { createApp } from "../runtime/app.ts";
import { replaceConsole } from "../runtime/console.ts";
import { sdkVersion } from "../runtime/sdk-version.ts";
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
    environment: process.env.FLEX_ENVIRONMENT,
    functionVersion: process.env.AWS_LAMBDA_FUNCTION_VERSION,
    sdkVersion,
  });

  replaceConsole(app.logger);

  const loadedAt = Date.now();

  let firstInvocation = true;

  return async (event, context) => {
    const appContext = appContextFrom(event, context, {
      loadedAt,
      firstInvocation,
    });

    firstInvocation = false;

    const response = await app.handle(() => appRequestFrom(event), appContext);

    return proxyResultFrom(response);
  };
}
