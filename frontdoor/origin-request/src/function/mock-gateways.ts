// A test user's choice of mock gateways, from `x-flex-mock-gateways`: the ids of the gateways
// whose mocks they want, separated by commas. The edge signs it into the caller token, where the
// gateway client reads it, and the mocks check it. Only the environment's test users may choose,
// and only the environment's own gateways.

import { MOCK_GATEWAYS_HEADER } from "@repo/platform-contract/headers";

import type { CloudFrontHeaders, MockGatewaysConfig } from "./types.ts";

// Why a choice was refused, as a fixed code.
export type MockGatewaysRefusal =
  /** The environment has no mock gateways. The CloudFront Function refuses this first. */
  | "no_mock_gateways"
  /** The caller isn't one of the environment's test users. */
  | "not_a_test_user"
  | "repeated"
  /** An empty entry, such as from a trailing comma. */
  | "empty_entry"
  /** A gateway the environment doesn't have. */
  | "unknown_gateway"
  | "duplicate_gateway";

export type MockGatewaysChoice =
  /** The gateways chosen, in the order given. None when the request names none. */
  | { readonly gatewayIds: readonly string[] }
  | { readonly refused: MockGatewaysRefusal };

const NONE: MockGatewaysChoice = { gatewayIds: [] };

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

  // Optional whitespace around each entry, as HTTP writes a list.
  const gatewayIds = value.value.split(",").map((entry) => entry.trim());
  for (const [index, id] of gatewayIds.entries()) {
    if (id === "") return { refused: "empty_entry" };
    if (!config.gatewayIds.includes(id)) return { refused: "unknown_gateway" };
    if (gatewayIds.indexOf(id) !== index) {
      return { refused: "duplicate_gateway" };
    }
  }
  return { gatewayIds };
}
