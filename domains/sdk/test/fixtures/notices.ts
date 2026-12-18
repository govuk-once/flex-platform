// A gateway for the tests of call routes, typed as a generated contract types one: an error
// envelope or a success envelope for each operation. Its client answers in this process, through
// the gateway client's own mock transport, with whatever the test's `answer` returns.

import type { GatewayClient } from "@govuk-once/flex-gateway-client";
import { createMockGatewayClient } from "@govuk-once/flex-gateway-client/mock";

type ErrorResponse = {
  readonly ok: false;
  readonly error: {
    readonly code: "NOT_FOUND" | "RATE_LIMITED" | "UPSTREAM_TIMEOUT";
  };
};

type Success<Outcome extends string, Data> =
  | ErrorResponse
  | ({
      readonly ok: true;
    } & { readonly outcome: Outcome; readonly data: Data });

export interface Notice {
  readonly id: string;
  readonly status: "READ" | "UNREAD" | (string & {});
  readonly tags: readonly string[];
  readonly note?: string;
}

export interface NoticesOperations {
  readonly listNotices: {
    readonly input: Record<string, never>;
    readonly response: Success<"ok", readonly Notice[]>;
  };
  readonly getNotice: {
    readonly input: { readonly noticeId: string; readonly verbose?: boolean };
    readonly response: Success<"ok", Notice>;
  };
  readonly searchNotices: {
    readonly input: {
      readonly status?: "READ" | "UNREAD";
      readonly tag?: readonly string[];
    };
    readonly response: Success<"ok", readonly Notice[]>;
  };
  readonly createNotice: {
    readonly input: { readonly payload: { readonly note: string } };
    readonly response: Success<"created", Notice>;
  };
  readonly updateNotice: {
    readonly input: {
      readonly noticeId: string;
      readonly notify?: boolean;
      readonly payload: { readonly status?: "READ" | "UNREAD" };
    };
    readonly response: Success<"accepted", null>;
  };
  readonly deleteNotice: {
    readonly input: { readonly noticeId: string };
    readonly response: Success<"no_content", null>;
  };
}

const OPERATIONS = [
  "listNotices",
  "getNotice",
  "searchNotices",
  "createNotice",
  "updateNotice",
  "deleteNotice",
] as const;

/** What the gateway was sent: the operation, and the input the route built. */
export interface NoticesCall {
  readonly operation: string;
  readonly input: unknown;
}

/**
 * The function a client package would export, its client answering with `answer`. Its mock answers
 * the same way, and offers no answer to choose.
 */
export function noticesGateway(answer: (call: NoticesCall) => unknown) {
  const client = (): GatewayClient<NoticesOperations> =>
    createMockGatewayClient<NoticesOperations>(
      "notices",
      OPERATIONS,
      (event) => {
        const { operation, input } = event as NoticesCall;

        return Promise.resolve(answer({ operation, input }));
      },
    );
  const mock = Object.assign(() => client(), {
    gatewayId: "notices",
    answers: {},
  } as const);

  return Object.assign(() => client(), {
    gatewayId: "notices",
    mock: () => Promise.resolve(mock),
  } as const);
}

export const NOTICE: Notice = { id: "n-1", status: "READ", tags: ["a"] };
