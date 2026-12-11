// Names derived from config, so nothing reads one back from a deployed stack. A gateway's function
// is named by `gatewayFunctionName` in @repo/gateway-core, which the client that invokes it uses
// too:
//
//   gateway-{environment}-{id}              a gateway's function, and its secret if it has its own
//   gateway-{environment}-{id}-execution    the role its function runs as
//   /flex/gateway/{environment}/{id}/function  its log group
//   gateway-{environment}-{id}-mock         its mock's function, by `gatewayMockFunctionName`
//   gateway-{environment}-{id}-mock-execution  the role its mock runs as
//   /flex/gateway/{environment}/{id}/mock   its mock's log group
//
// The mock's names are the longer ones, so they are the ones held to each limit: whether an
// environment has mocks never decides whether a gateway's names fit.
//
// The prefix is a boundary: the Lambda endpoint in the domain account's network, and each domain's
// execution role, let a domain invoke any function whose name starts with `gateway-{environment}-`,
// through its `live` alias. So no other function the gateways section creates may have it.
//
// The same holds for roles and secrets. The network's `secretsmanager` and `sts` endpoints let any
// role named `gateway-{environment}-*-execution` through, to any secret named
// `gateway-{environment}-*` in the account, and the caller token's public keys bucket lets any role
// named that way in a domain account read them. So no other role or secret may have those names.
//
// A gateway's schedule runs in a function of its own, outside the prefix, so no domain may invoke
// it and no endpoint lets its role through as a gateway's:
//
//   gateway-schedule-{environment}-{id}-{name}             the function, and its schedule
//   gateway-schedule-{environment}-{id}-{name}-execution   the role its function runs as
//   gateway-schedule-{environment}-{id}-{name}-scheduler   the role its schedule invokes it as
//   gateway-schedule-{environment}-{id}-{name}-failed      the alarm on a failed run
//   gateway-schedule-{environment}-{id}-{name}-missed      the alarm on a run that didn't happen
//   /flex/gateway/{environment}/{id}/schedule/{name}       its log group
//
// The network's `secretsmanager` endpoint lets any role named
// `gateway-schedule-{environment}-*-execution` read what a gateway's role may, and write the
// secrets a gateway's stack creates. An environment named `schedule`, or starting `schedule-`,
// would hold these names inside its own gateways' prefix, so config refuses one.

import {
  assertScheduleName,
  GATEWAY_FUNCTION_ALIAS,
  gatewayFunctionName,
  gatewayFunctionPrefix,
  gatewayMockFunctionName,
} from "@repo/gateway-core";

// IAM's limit on a role's name.
const ROLE_NAME_LENGTH = 64;
// The same limit, Lambda's on a function's name and EventBridge Scheduler's on a schedule's.
const NAME_LENGTH = 64;

function fitting(kind: string, name: string): string {
  if (name.length > NAME_LENGTH) {
    throw new Error(
      `The ${kind} name ${name} is longer than AWS's ${NAME_LENGTH} characters.`,
    );
  }
  return name;
}

/** Every gateway's function in the environment, and each one's versions and aliases. */
export function gatewayFunctionPattern(environment: string): string {
  return `${gatewayFunctionPrefix(environment)}*`;
}

/**
 * Every gateway's function in the environment, by the alias its client invokes and no other way.
 * A grant that names it refuses the function without a qualifier, which is the code and
 * configuration a deploy is still changing, and every numbered version.
 */
export function gatewayAliasPattern(environment: string): string {
  return `${gatewayFunctionPattern(environment)}:${GATEWAY_FUNCTION_ALIAS}`;
}

/** The role every gateway's function in the environment runs as. */
export function gatewayRolePattern(environment: string): string {
  return `${gatewayFunctionPrefix(environment)}*-execution`;
}

/**
 * Every secret a gateway's stack creates in the environment, with the six characters Secrets
 * Manager adds to each one's ARN.
 */
export function gatewaySecretPattern(environment: string): string {
  return `${gatewayFunctionPrefix(environment)}*`;
}

function executionRoleName(functionName: string): string {
  const name = `${functionName}-execution`;
  if (name.length > ROLE_NAME_LENGTH) {
    throw new Error(
      `The role name ${name} is longer than IAM's ${ROLE_NAME_LENGTH} characters.`,
    );
  }
  return name;
}

/** The role a gateway's function runs as. */
export function gatewayRoleName(
  environment: string,
  gatewayId: string,
): string {
  gatewayMockRoleName(environment, gatewayId);
  return executionRoleName(gatewayFunctionName(environment, gatewayId));
}

/** The role a gateway's mock runs as. */
export function gatewayMockRoleName(
  environment: string,
  gatewayId: string,
): string {
  return executionRoleName(gatewayMockFunctionName(environment, gatewayId));
}

/** The log group a gateway's function writes to. */
export function gatewayLogGroupName(
  environment: string,
  gatewayId: string,
): string {
  gatewayFunctionName(environment, gatewayId);
  return `/flex/gateway/${environment}/${gatewayId}/function`;
}

/** The log group a gateway's mock writes to. */
export function gatewayMockLogGroupName(
  environment: string,
  gatewayId: string,
): string {
  gatewayFunctionName(environment, gatewayId);
  return `/flex/gateway/${environment}/${gatewayId}/mock`;
}

/**
 * The secret a gateway's stack creates, for a gateway whose upstream doesn't hold one. Secrets
 * Manager adds six characters of its own to the ARN, so a policy names it by a pattern.
 */
export function gatewaySecretName(
  environment: string,
  gatewayId: string,
): string {
  return gatewayFunctionName(environment, gatewayId);
}

/** The start of every schedule's function name in an environment, outside the gateways' prefix. */
function scheduleFunctionPrefix(environment: string): string {
  // Holds the environment's name to the same rule as a gateway's.
  gatewayFunctionPrefix(environment);
  return `gateway-schedule-${environment}-`;
}

/**
 * Whether an environment's gateways' prefix would hold another environment's schedule names, as
 * `schedule` or `schedule-dev` would.
 */
export function holdsScheduleNames(environment: string): boolean {
  return environment === "schedule" || environment.startsWith("schedule-");
}

/** A gateway's schedule's function, which its schedule is named for too. */
export function scheduleFunctionName(
  environment: string,
  gatewayId: string,
  name: string,
): string {
  gatewayFunctionName(environment, gatewayId);
  assertScheduleName(name);
  return fitting(
    "function",
    `${scheduleFunctionPrefix(environment)}${gatewayId}-${name}`,
  );
}

/** The role a schedule's function runs as. */
export function scheduleRoleName(
  environment: string,
  gatewayId: string,
  name: string,
): string {
  return fitting(
    "role",
    `${scheduleFunctionName(environment, gatewayId, name)}-execution`,
  );
}

/** The role EventBridge Scheduler invokes a schedule's function as. */
export function schedulerRoleName(
  environment: string,
  gatewayId: string,
  name: string,
): string {
  return fitting(
    "role",
    `${scheduleFunctionName(environment, gatewayId, name)}-scheduler`,
  );
}

/** The alarm on a schedule's run that failed. */
export function scheduleFailedAlarmName(
  environment: string,
  gatewayId: string,
  name: string,
): string {
  return `${scheduleFunctionName(environment, gatewayId, name)}-failed`;
}

/** The alarm on a schedule's run that didn't happen. */
export function scheduleMissedAlarmName(
  environment: string,
  gatewayId: string,
  name: string,
): string {
  return `${scheduleFunctionName(environment, gatewayId, name)}-missed`;
}

/** The log group a schedule's function writes to. */
export function scheduleLogGroupName(
  environment: string,
  gatewayId: string,
  name: string,
): string {
  scheduleFunctionName(environment, gatewayId, name);
  return `/flex/gateway/${environment}/${gatewayId}/schedule/${name}`;
}

/** Every schedule's function in the environment. */
export function scheduleFunctionPattern(environment: string): string {
  return `${scheduleFunctionPrefix(environment)}*`;
}

/** The role every schedule's function in the environment runs as. */
export function scheduleRolePattern(environment: string): string {
  return `${scheduleFunctionPrefix(environment)}*-execution`;
}
