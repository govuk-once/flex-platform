// A domain's function, as the entry point `flex build` writes exports it. Everything that does
// not change between invocations is done as the function loads: the environment checked, the
// configuration checked and its routes compiled, the function's and SDK's versions read, and
// `console` replaced. The function has loaded once that is done. Each invocation is translated for
// the app, which answers it and logs it.

import { requiredEnv } from "@repo/utils/required-env";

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
  // The gateway client names each gateway's function from it, on its first call, and reads it
  // itself. Checked here so a function deployed without it never starts, rather than failing every
  // gateway call.
  const environment = requiredEnv("FLEX_ENVIRONMENT");

  const app = createApp(domain, {
    environment,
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
