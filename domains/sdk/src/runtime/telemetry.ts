// An event for each way a request can end, and what each adds to the status, the duration and the
// cold start. Every value is a fixed code, a name from configuration, a source location or a
// problem the SDK wrote, never a value from a request, a response or an error's message.

import type { InvocationFailure } from "@govuk-once/flex-gateway-client";
import type { CallResult } from "@govuk-once/flex-gateway-client/caller";

import type { JsonRefusal } from "./request-input.ts";

export type RequestPart = "query" | "params" | "body" | "unsealed";

/** Why a part was refused. A code names the fault, not the part, so it counts across parts. */
export type InputRefusal =
  | JsonRefusal
  | "undeclared"
  | "not_one_segment"
  | "missing"
  | "content_type"
  | "not_text"
  | "invalid";

export type DeadlineStep = "before_handler" | "handler" | "response";

type NoDetails = Readonly<Record<never, never>>;

interface Frames {
  readonly frames: readonly string[];
}

interface EventDetails {
  readonly domain_request_answered: NoDetails;
  readonly domain_request_server_error: NoDetails;
  readonly domain_caller_token_unreadable: NoDetails;
  readonly domain_unsealed_unreadable: NoDetails;
  readonly domain_path_rejected: NoDetails;
  readonly domain_route_unknown: NoDetails;
  readonly domain_method_rejected: NoDetails;
  readonly domain_input_rejected: {
    readonly part: RequestPart;
    readonly reason: InputRefusal;
  };
  readonly domain_deadline_passed: { readonly step: DeadlineStep };
  readonly domain_gateway_called: CallResult & {
    readonly gateway: string;
    readonly operation: string;
    readonly startMs: number;
    readonly durationMs: number;
  };
  readonly domain_gateway_call_uncaught: {
    readonly reason: InvocationFailure;
    readonly gateway: string | undefined;
    readonly operation: string | undefined;
  };
  readonly domain_result_invalid: { readonly problem: string };
  readonly domain_gateway_data_refused: {
    readonly problem: string;
    readonly gateway: string;
    readonly operation: string;
  };
  readonly domain_schema_failed: Frames & {
    readonly part: RequestPart | "response";
  };
  readonly domain_handler_failed: Frames;
  readonly domain_failed: Frames;
}

export type DomainEventName = keyof EventDetails;

export type DomainEvent = {
  readonly [Event in DomainEventName]: {
    readonly event: Event;
    readonly details: EventDetails[Event];
  };
}[DomainEventName];
