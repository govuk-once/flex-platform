// An event for each way a call can end, for each call to its upstream, and for each load of what
// the gateway caches for itself. A schedule's run has its own, for how it ends, each access to the
// secret and each request its script makes. Every value is a fixed code, a name from configuration
// or a driver, or a source location, never a value from the call's input, its result or an error's
// message.

import type { ErrorCode, SignalRuling } from "@repo/gateway-core";

export type DispatchStep =
  | "envelope"
  | "token"
  | "routing"
  | "bindings"
  | "input"
  | "deadline"
  | "execute"
  | "outcome"
  | "response";

export interface FinishedCallDetails {
  readonly durationMs: number;
  readonly coldStart: boolean;
  readonly signal: SignalRuling;
  readonly upstreamMs: number;
  readonly upstreamCallCount: number;
}

// A call the driver said nothing of has neither an outcome nor a code.
export interface UpstreamCalledDetails {
  readonly durationMs: number;
  readonly replayed: boolean;
  readonly credentialsRefused: boolean;
  readonly outcome?: string;
  readonly code?: ErrorCode;
}

export type CacheName = "secret" | "caller_token_keys" | "role_credentials";

export interface CacheLoadedDetails {
  readonly cache: CacheName;
  readonly refresh: boolean;
  readonly durationMs: number;
  readonly reason?: string;
}

export interface ScheduleEndedDetails {
  readonly durationMs: number;
}

export interface ScheduleSecretDetails {
  readonly action: "read" | "write";
  readonly durationMs: number;
  readonly reason?: string;
}

// A request a script made with `ctx.fetch`. Never its address, method or status, which are the
// script's own and may carry what it sends.
export interface ScheduleRequestDetails {
  readonly durationMs: number;
  readonly reason?: string;
}

interface EventDetails {
  readonly gateway_call_answered: FinishedCallDetails & {
    readonly outcome: string;
  };
  readonly gateway_call_refused: FinishedCallDetails & {
    readonly code: ErrorCode;
  };
  readonly gateway_call_failed: FinishedCallDetails & {
    readonly step: DispatchStep;
    readonly frames: readonly string[];
  };
  // A name the gateway's schemas declare, or the driver's own, and where its value was refused:
  // schema locations or fixed text. Never the value.
  readonly gateway_meta_left_out: {
    readonly name: string;
    readonly reason: string;
  };
  readonly gateway_upstream_called: UpstreamCalledDetails;
  readonly gateway_cache_loaded: CacheLoadedDetails;
  readonly gateway_schedule_started: Record<string, never>;
  readonly gateway_schedule_finished: ScheduleEndedDetails;
  readonly gateway_schedule_timed_out: ScheduleEndedDetails;
  readonly gateway_schedule_failed: ScheduleEndedDetails &
    ({ readonly code: ErrorCode } | { readonly frames: readonly string[] });
  readonly gateway_schedule_secret_accessed: ScheduleSecretDetails;
  readonly gateway_schedule_fetched: ScheduleRequestDetails;
}

type GatewayEventName = keyof EventDetails;

export type GatewayEvent = {
  readonly [Event in GatewayEventName]: {
    readonly event: Event;
    readonly details: EventDetails[Event];
  };
}[GatewayEventName];
