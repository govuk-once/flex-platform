// A gateway's function is reached by a name derived from its environment and its id. The client
// that calls it and the stack that deploys it both build the name here, so a domain is never
// given one.

import { isPlatformName } from "@repo/cloudfront-js-utils/is-platform-name";

// Lambda's limit on a function's name, without its qualifier.
const FUNCTION_NAME_LENGTH = 64;

// The rule for a name in the infrastructure's config, which an environment's name is, so a
// gateway's id is held to it too.
function assertPlatformName(kind: string, name: string): void {
  if (!isPlatformName(name)) {
    throw new Error(
      `The ${kind} ${JSON.stringify(name)} must be 1 to 32 lowercase letters, digits and hyphens, starting with a letter and not ending with a hyphen.`,
    );
  }
}

// What a gateway's mock adds to the gateway's function name.
const MOCK_SUFFIX = "-mock";

/**
 * Refuses an id that cannot name a gateway's function or its client package. An id may hold
 * hyphens, so one that ends as a mock's name does would name another gateway's mock.
 */
export function assertGatewayId(gatewayId: string): void {
  assertPlatformName("gateway id", gatewayId);
  if (gatewayId.endsWith(MOCK_SUFFIX)) {
    throw new Error(
      `The gateway id ${JSON.stringify(gatewayId)} ends in ${JSON.stringify(MOCK_SUFFIX)}, which would name another gateway's mock.`,
    );
  }
}

/**
 * The start of every gateway's function name in an environment, `gateway-<environment>-`. Every
 * domain in the environment may invoke a function with this prefix, so nothing else is given it.
 */
export function gatewayFunctionPrefix(environment: string): string {
  assertPlatformName("environment", environment);
  return `gateway-${environment}-`;
}

/** The gateway's function name, `gateway-<environment>-<id>`. */
export function gatewayFunctionName(
  environment: string,
  gatewayId: string,
): string {
  assertGatewayId(gatewayId);
  const name = `${gatewayFunctionPrefix(environment)}${gatewayId}`;
  // Its mock's name is the longer one, so it is the one held to the limit: whether an environment
  // has mocks never decides whether a gateway's name fits.
  const mock = `${name}${MOCK_SUFFIX}`;
  if (mock.length > FUNCTION_NAME_LENGTH) {
    throw new Error(
      `The function name ${mock}, the gateway's mock's, is longer than Lambda's ${FUNCTION_NAME_LENGTH} characters.`,
    );
  }
  return name;
}

/**
 * The function name of the gateway's mock, `gateway-<environment>-<id>-mock`, in an environment
 * with test users. It has the prefix every domain may invoke, by its own `live` alias.
 */
export function gatewayMockFunctionName(
  environment: string,
  gatewayId: string,
): string {
  return `${gatewayFunctionName(environment, gatewayId)}${MOCK_SUFFIX}`;
}

/**
 * The rule for a schedule's name, which is the last part of its function's and its roles' names,
 * after the gateway's id. An id may hold hyphens, so a name holds none, and the two split one way.
 * The length leaves room for the rest of a role's name in IAM's 64 characters.
 */
export const SCHEDULE_NAME: RegExp = /^[a-z][A-Za-z\d]*$/;
export const SCHEDULE_NAME_LENGTH = 24;

/** Refuses a name that cannot name a schedule's function and roles. */
export function assertScheduleName(name: string): void {
  if (!SCHEDULE_NAME.test(name) || name.length > SCHEDULE_NAME_LENGTH) {
    throw new Error(
      `The schedule name ${JSON.stringify(name)} must be 1 to ${SCHEDULE_NAME_LENGTH} letters and digits, starting with a lowercase letter.`,
    );
  }
}

/** The one alias of a gateway's function, which every client invokes. */
export const GATEWAY_FUNCTION_ALIAS = "live";
