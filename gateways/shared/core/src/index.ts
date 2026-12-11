// Shared shapes, error metadata and gateway names, depending only on @repo/cloudfront-js-utils.
// Consumers can name the wire contract without installing the runtime. Parsing and GatewayError
// remain in the runtime.
export type {
  DriverContext,
  DriverLogFields,
  DriverLogger,
  ExecuteFn,
  OperationHandler,
  OperationResult,
  UpstreamAttempt,
  UpstreamResult,
} from "./driver.ts";
export type {
  EnvelopeError,
  EnvelopeInbound,
  EnvelopeMeta,
  EnvelopeResponse,
  EnvelopeSuccess,
  MetaValue,
  SecureClaim,
  SecureClaims,
} from "./envelope.ts";
export { isSecureClaim, SECURE_CLAIMS } from "./envelope.ts";
export type { ErrorCode, ErrorRuling, SignalRuling } from "./errors.ts";
export { ERROR_CODES, isErrorCode } from "./errors.ts";
export {
  assertGatewayId,
  assertScheduleName,
  GATEWAY_FUNCTION_ALIAS,
  gatewayFunctionName,
  gatewayFunctionPrefix,
  gatewayMockFunctionName,
  SCHEDULE_NAME,
  SCHEDULE_NAME_LENGTH,
} from "./names.ts";
export type {
  ScheduleAccess,
  ScheduleContext,
  ScheduleScript,
  SecretChanges,
  SecretReader,
  SecretWriter,
} from "./schedule.ts";
export type {
  GatewaySchemas,
  JSONSchema,
  OperationSchemas,
} from "./schemas.ts";
export type {
  SecretObject,
  SecretProvider,
  SecretReadOptions,
} from "./secret.ts";
export type { Validator } from "./validator.ts";
