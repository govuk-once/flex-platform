// The gateway caches what it needs to authenticate: its secret, the caller token's keys and a
// role's credentials. Each load into a cache is one line, with how long it took. A load made for a
// call is logged through that call's logger, so it carries the call's IDs.

import { AsyncLocalStorage } from "node:async_hooks";

import { loggableErrorName } from "@repo/utils/loggable-error-name";
import { startTimer } from "@repo/utils/start-timer";

import type { LogSink } from "./logging.ts";
import type {
  CacheLoadedDetails,
  CacheName,
  GatewayEvent,
} from "./telemetry.ts";

const CACHE_LOAD_MESSAGES: Readonly<
  Record<CacheName, { readonly loaded: string; readonly failed: string }>
> = {
  secret: {
    loaded: "The gateway secret was read",
    failed: "The gateway secret could not be read",
  },
  caller_token_keys: {
    loaded: "The caller token's keys were read",
    failed: "The caller token's keys could not be read",
  },
  role_credentials: {
    loaded: "The role was assumed",
    failed: "The role could not be assumed",
  },
};

export function logCacheLoad(
  log: LogSink | undefined,
  details: CacheLoadedDetails,
): void {
  const telemetry = {
    event: "gateway_cache_loaded",
    details,
  } satisfies GatewayEvent;

  const messages = CACHE_LOAD_MESSAGES[details.cache];

  try {
    if (details.reason === undefined) {
      log?.info({ telemetry }, messages.loaded);
    } else {
      log?.warn({ telemetry }, messages.failed);
    }
  } catch {
    // Logging never fails the load.
  }
}

const logStore = new AsyncLocalStorage<LogSink>();

// Every cache load `work` makes, however deep, is logged to `log`.
export function logCacheLoadsTo<T>(log: LogSink, work: () => T): T {
  return logStore.run(log, work);
}

export type CacheLoadTimer = <T>(load: () => Promise<T>) => Promise<T>;

// Times each load of one cache. Every load after the first is a refresh.
export function cacheLoadTimer(cache: CacheName): CacheLoadTimer {
  let refresh = false;

  return async (load) => {
    const details = { cache, refresh };

    refresh = true;

    const log = logStore.getStore();

    const elapsedMs = startTimer();

    try {
      const value = await load();

      logCacheLoad(log, { ...details, durationMs: elapsedMs() });

      return value;
    } catch (error: unknown) {
      logCacheLoad(log, {
        ...details,
        durationMs: elapsedMs(),
        reason: loggableErrorName(error),
      });

      throw error;
    }
  };
}
