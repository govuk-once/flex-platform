// An event for each way a call can end. Every value is a fixed code, a name from configuration or
// a source location, never a value from the call's input, its result or an error's message.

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
}

type GatewayEventName = keyof EventDetails;

export type GatewayEvent = {
  readonly [Event in GatewayEventName]: {
    readonly event: Event;
    readonly details: EventDetails[Event];
  };
}[GatewayEventName];
