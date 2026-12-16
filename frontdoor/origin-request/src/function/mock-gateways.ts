// A test user's choice of mock gateways, from `x-flex-mock-gateways`: the ids of the gateways
// whose mocks they want, separated by commas, each followed by any answers they chose from it, as
// `;<operation>=<answer>`. The edge signs the choice into the caller token, where the gateway client
// reads the gateways, and the mocks check it. Only the environment's test users may choose, and only
// the environment's own gateways. The edge holds an answer to its form alone: what a gateway's mock
// can answer is the mock's to know, and it refuses the rest.

import {
  MOCK_GATEWAYS_HEADER,
  MOCK_GATEWAYS_MAX_LENGTH,
} from "@repo/platform-contract/headers";
import {
  isMockAnswerChoice,
  type MockAnswers,
} from "@repo/platform-contract/mock-answers";

import type { CloudFrontHeaders, MockGatewaysConfig } from "./types.ts";

// Why a choice was refused, as a fixed code.
export type MockGatewaysRefusal =
  /** The environment has no mock gateways. The CloudFront Function refuses this first. */
  | "no_mock_gateways"
  /** The caller isn't one of the environment's test users. */
  | "not_a_test_user"
  | "repeated"
  | "too_long"
  /** An empty entry, such as from a trailing comma. */
  | "empty_entry"
  /** A gateway the environment doesn't have. */
  | "unknown_gateway"
  | "duplicate_gateway"
  /** An answer that isn't `<operation>=<answer>`, each of its own form. */
  | "malformed_answer"
  /** Two answers for one operation. */
  | "duplicate_answer";

export type MockGatewaysChoice =
  /**
   * The gateways chosen, in the order given, and the answers chosen from each that has any. None
   * when the request names none.
   */
  | { readonly gatewayIds: readonly string[]; readonly answers: MockAnswers }
  | { readonly refused: MockGatewaysRefusal };

const NONE: MockGatewaysChoice = { gatewayIds: [], answers: {} };

/** The mock gateways the request chooses, for a caller whose token `issuer` signed. */
export function chosenMockGateways(
  headers: CloudFrontHeaders,
  issuer: string,
  config: MockGatewaysConfig | null,
): MockGatewaysChoice {
  const values = headers[MOCK_GATEWAYS_HEADER];
  if (values === undefined) return NONE;
  if (config === null) return { refused: "no_mock_gateways" };
  if (issuer !== config.issuer) return { refused: "not_a_test_user" };
  const [value, ...others] = values;
  if (value === undefined || others.length > 0) return { refused: "repeated" };

  if (value.value.length > MOCK_GATEWAYS_MAX_LENGTH) {
    return { refused: "too_long" };
  }
  return readChoice(value.value, config.gatewayIds);
}

// The header's value: each gateway, one of `known`, and the answers chosen from it.
function readChoice(
  value: string,
  known: readonly string[],
): MockGatewaysChoice {
  const answers = new Map<string, Readonly<Record<string, string>>>();
  const gatewayIds: string[] = [];
  for (const entry of value.split(",")) {
    // Optional whitespace around each part, as HTTP writes a list and its parameters.
    const [id = "", ...choices] = entry.split(";").map((part) => part.trim());
    if (id === "") return { refused: "empty_entry" };
    if (!known.includes(id)) return { refused: "unknown_gateway" };
    if (gatewayIds.includes(id)) return { refused: "duplicate_gateway" };
    gatewayIds.push(id);

    const chosen = chosenAnswers(choices);
    if (typeof chosen === "string") return { refused: chosen };
    if (chosen.size > 0) answers.set(id, Object.fromEntries(chosen));
  }
  return { gatewayIds, answers: Object.fromEntries(answers) };
}

// One gateway's answers, by operation, or why they were refused.
function chosenAnswers(
  choices: readonly string[],
): ReadonlyMap<string, string> | MockGatewaysRefusal {
  const chosen = new Map<string, string>();
  for (const choice of choices) {
    const [operation = "", answer = "", ...rest] = choice.split("=");
    if (rest.length > 0 || !isMockAnswerChoice(operation, answer)) {
      return "malformed_answer";
    }
    if (chosen.has(operation)) return "duplicate_answer";
    chosen.set(operation, answer);
  }
  return chosen;
}
