import type { GatewayConfig } from "./types.ts";

// Every gateway config deploys. Each is named after its upstream's environment and, where the
// upstream gives each account its own secret and role, the consumer it knows that account as. A
// domain account lists the gateways it runs.

export const UDP_DEV_FLEXPLATFORMDEV: GatewayConfig = {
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

export const UDP_DEV_FLEXDEVELOPMENT: GatewayConfig = {
  id: "udp",
  hostnames: ["akwr19kci3.execute-api.eu-west-2.amazonaws.com"],
  placement: "isolated",
  secret:
    "arn:aws:secretsmanager:eu-west-2:542403648748:secret:/udp/dev/consumers/flexdevelopment/config-LPFz1I",
  target: null,
  roleArns: [
    "arn:aws:iam::542403648748:role/dev-consumer-flexdevelopment-role",
  ],
  privateApiArns: ["arn:aws:execute-api:eu-west-2:542403648748:akwr19kci3"],
};

export const UDP_STAG_FLEXPLATFORMSTAGING: GatewayConfig = {
  id: "udp",
  hostnames: ["p7wkbt2a9b.execute-api.eu-west-2.amazonaws.com"],
  placement: "isolated",
  secret:
    "arn:aws:secretsmanager:eu-west-2:646082656986:secret:/udp/stag/consumers/flexplatformstaging/config-M1wZnt",
  target: null,
  roleArns: [
    "arn:aws:iam::646082656986:role/stag-consumer-flexplatformstaging-role",
  ],
  privateApiArns: ["arn:aws:execute-api:eu-west-2:646082656986:p7wkbt2a9b"],
};

export const UDP_STAG_FLEXSTAGING: GatewayConfig = {
  id: "udp",
  hostnames: ["p7wkbt2a9b.execute-api.eu-west-2.amazonaws.com"],
  placement: "isolated",
  secret:
    "arn:aws:secretsmanager:eu-west-2:646082656986:secret:/udp/stag/consumers/flexstaging/config-3hAMk5",
  target: null,
  roleArns: ["arn:aws:iam::646082656986:role/stag-consumer-flexstaging-role"],
  privateApiArns: ["arn:aws:execute-api:eu-west-2:646082656986:p7wkbt2a9b"],
};
