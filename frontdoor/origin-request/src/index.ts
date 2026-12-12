// What runs in the function, for the infrastructure that deploys it. The build is `./build`.
export { HEADERS_SET_BY_FUNCTION } from "./function/forward.ts";
export { SIGNING_REGION } from "./function/sign.ts";
export type {
  MockGatewaysConfig,
  OriginRequestConfig,
} from "./function/types.ts";
