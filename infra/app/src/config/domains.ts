import type { DomainConfig, RepositoryConfig } from "./types.ts";

// Each stage's domains, with the repository that releases them. A domain account lists each one it
// hosts, as defined here, or with `disabled: true` added.

// The platform team's own domains.
const FLEX_PLATFORM_DOMAIN_SANDBOX: RepositoryConfig = {
  name: "govuk-once/flex-platform-domain-sandbox",
  id: "1460189064",
  ownerId: "241280733",
};

// The domains the platform's users build.
const FLEX_DOMAINS: RepositoryConfig = {
  name: "govuk-once/flex-domains",
  id: "1492682078",
  ownerId: "241280733",
};

export const PLATFORM_DEV = {
  example: { name: "example", repository: FLEX_PLATFORM_DOMAIN_SANDBOX },
} satisfies Record<string, DomainConfig>;

export const PLATFORM_PROD = {
  udp: { name: "udp", repository: FLEX_DOMAINS },
  uns: { name: "uns", repository: FLEX_DOMAINS },
} satisfies Record<string, DomainConfig>;
