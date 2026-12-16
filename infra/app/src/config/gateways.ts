import type { GatewayConfig } from "./types.ts";

// Every gateway config deploys. Each upstream has a config for each domain account that runs its
// gateway, keyed by that account, because an upstream gives each account its own secret and role.
// A domain account lists the gateways it runs.

export const UDP = {
  FLEX_PLATFORM_DEV: {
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
  },
  FLEX_PLATFORM_STAGING: {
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
  },
  FLEX_DOMAIN_DEV: {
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
  },
  FLEX_DOMAIN_STAGING: {
    id: "udp",
    hostnames: ["p7wkbt2a9b.execute-api.eu-west-2.amazonaws.com"],
    placement: "isolated",
    secret:
      "arn:aws:secretsmanager:eu-west-2:646082656986:secret:/udp/stag/consumers/flexstaging/config-3hAMk5",
    target: null,
    roleArns: ["arn:aws:iam::646082656986:role/stag-consumer-flexstaging-role"],
    privateApiArns: ["arn:aws:execute-api:eu-west-2:646082656986:p7wkbt2a9b"],
  },
} satisfies Record<string, GatewayConfig>;

export const UNS = {
  FLEX_PLATFORM_DEV: {
    id: "uns",
    hostnames: ["fyh0x3pti5.execute-api.eu-west-2.amazonaws.com"],
    placement: "isolated",
    secret:
      "arn:aws:secretsmanager:eu-west-2:674663567518:secret:uns-dev/flex-evo/consumer/098640806149-QiXjyE",
    target: null,
    roleArns: [
      "arn:aws:iam::674663567518:role/uns-dev-iamr-flex-evo-invoker-098640806149",
    ],
    privateApiArns: ["arn:aws:execute-api:eu-west-2:674663567518:fyh0x3pti5"],
  },
  FLEX_PLATFORM_STAGING: {
    id: "uns",
    hostnames: ["l0bfajr87f.execute-api.eu-west-2.amazonaws.com"],
    placement: "isolated",
    secret:
      "arn:aws:secretsmanager:eu-west-2:228546881614:secret:uns-stg/flex-evo/consumer/179512357753-QisaKH",
    target: null,
    roleArns: [
      "arn:aws:iam::228546881614:role/uns-stg-iamr-flex-evo-invoker-179512357753",
    ],
    privateApiArns: ["arn:aws:execute-api:eu-west-2:228546881614:l0bfajr87f"],
  },
  FLEX_DOMAIN_DEV: {
    id: "uns",
    hostnames: ["fyh0x3pti5.execute-api.eu-west-2.amazonaws.com"],
    placement: "isolated",
    secret:
      "arn:aws:secretsmanager:eu-west-2:674663567518:secret:uns-dev/flex-evo/consumer/168789041282-CzEUcN",
    target: null,
    roleArns: [
      "arn:aws:iam::674663567518:role/uns-dev-iamr-flex-evo-invoker-168789041282",
    ],
    privateApiArns: ["arn:aws:execute-api:eu-west-2:674663567518:fyh0x3pti5"],
  },
  FLEX_DOMAIN_STAGING: {
    id: "uns",
    hostnames: ["l0bfajr87f.execute-api.eu-west-2.amazonaws.com"],
    placement: "isolated",
    secret:
      "arn:aws:secretsmanager:eu-west-2:228546881614:secret:uns-stg/flex-evo/consumer/187157282680-elqz9f",
    target: null,
    roleArns: [
      "arn:aws:iam::228546881614:role/uns-stg-iamr-flex-evo-invoker-187157282680",
    ],
    privateApiArns: ["arn:aws:execute-api:eu-west-2:228546881614:l0bfajr87f"],
  },
} satisfies Record<string, GatewayConfig>;
