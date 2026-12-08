import type { GatewayConfig } from "./types.ts";

// Every gateway config deploys, each named after its upstream's environment. A domain account
// lists the gateways it runs.

export const UDP_DEV: GatewayConfig = {
  id: "udp",
  hostnames: ["akwr19kci3.execute-api.eu-west-2.amazonaws.com"],
  placement: "isolated",
  secret:
    "arn:aws:secretsmanager:eu-west-2:542403648748:secret:/udp/dev/consumers/flexplatformdev/config-jpkMsv",
  target: null,
  roleArns: [
    "arn:aws:iam::542403648748:role/dev-consumer-flexplatformdev-role",
  ],
  privateApiArns: ["arn:aws:execute-api:eu-west-2:542403648748:akwr19kci3"],
};

export const UNS_DEV: GatewayConfig = {
  id: "uns",
  hostnames: ["fyh0x3pti5.execute-api.eu-west-2.amazonaws.com"],
  placement: "isolated",
  secret:
    "arn:aws:secretsmanager:eu-west-2:674663567518:secret:uns-dev/flex/consumer-dC41Ci",
  target: null,
  roleArns: [
    "arn:aws:iam::674663567518:role/uns-dev-iamr-api-gateway-flex-private-private-invoker-evo",
  ],
  privateApiArns: ["arn:aws:execute-api:eu-west-2:674663567518:fyh0x3pti5"],
};
