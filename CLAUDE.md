# CLAUDE.md

Flex is the platform behind the GOV.UK app. This repository holds the platform: the Frontdoor,
domain hosting, the domain SDK, the gateways and their libraries, the CDK app that deploys them, and
shared development tooling. `docs/src/content/docs/start/platform.mdx` says what is built and what
is planned.

The documentation site in `docs/src/content/docs/` is the source of truth for how the platform
works and the rules for changing it. The pages below hold the rules every change follows, and are
imported here so they are always in context:

@docs/src/content/docs/start/working-in-the-repo.md
@docs/src/content/docs/start/conventions.md
@docs/src/content/docs/reference/design-constraints.md

## Left to a person

- Run `pnpm schemas` only when asked. It reaches the network and writes schema versions, and a
  person reviews what it writes.
- Run `pnpm release` only when asked. It chooses what is published and at which versions, and a
  person makes that decision.
- Never add the `schema-history-override` label to a pull request. It exists so that a person
  decides to change a merged version.

## Reading the site

A link on the site such as `/flex-platform/gateways/overview/#a-request` is the file
`docs/src/content/docs/gateways/overview.md` (or `.mdx`), at that heading. The home page,
`/flex-platform/`, is `index.mdx`. Before you change an area, read its page:

| Area | Page |
|---|---|
| The platform's sections | `start/platform.mdx`, `frontdoor/`, `domains/` |
| What is implemented and what is planned | `start/platform.mdx` |
| Packages, where each lives and what it depends on | `reference/packages.mdx` |
| How a gateway works, dispatch order, placement | `gateways/overview.mdx` |
| Configuration, policy, payload logging, bindings | `gateways/configuration.md` |
| A gateway's log lines and the IDs on them | `gateways/logging.md` |
| Schedules, their scripts, a run and its access to the secret | `gateways/schedules.md` |
| Schema versions and `gateway-schemas` | `gateways/schemas.md` |
| Deriving schemas, from a description or the configuration | `drivers/contract.md`, `codegen/checks.md` |
| Compatibility between versions | `gateways/compatibility.md` |
| Envelopes, `meta`, error codes, health | `gateways/responses.md` |
| A gateway's mock, its fixtures and `pnpm fixtures` | `gateways/fixtures.md` |
| Codegen output, checks, entry point, bundle, contract | `codegen/` |
| The driver contract, and writing a driver | `drivers/contract.md`, `drivers/writing-a-driver.mdx` |
| The openapi-rest driver | `drivers/openapi-rest/` |
| Environment variables and the secret | `reference/environment.md` |
| The layout of every platform log line, its IDs, and following a request | `reference/telemetry.md` |
| Releasing packages, the record, candidates | `start/releasing.md` |
| The accounts and why they are split, stages, stacks, and the rules for stacks | `infrastructure/overview.mdx` |
| The CDK app's config and its checks | `infrastructure/config.md` |
| Deploying a stage, waves | `infrastructure/deploying.mdx` |
| Cross-region values, a function behind CloudFront, a table's policy | `infrastructure/building-blocks.md` |
| Synth checks, tags, feature flags, CDK tests | `infrastructure/checks-and-tests.md` |
| The network, endpoints, private APIs | `infrastructure/network.mdx` |
| DNS Firewall and the allowlist | `infrastructure/dns-filtering.md` |
| The caller token, its keys and their rotation | `frontdoor/caller-token.mdx`, `frontdoor/key-rotation.mdx` |
| Sealing a value, unsealing, the sealing keys and the JWKS endpoint | `frontdoor/sealing-keys.md` |
| Adding a gateway | `gateways/creating-a-gateway.md` |
| The domain SDK, and a domain's files | `domains/overview.mdx` |
| A domain's configuration and its checks | `domains/configuration.md` |
| A handler's types, context and results | `domains/handlers.mdx` |
| Building the domain's function, its Lambda handler, its event and the deadline | `domains/lambda-handler.mdx` |
| How the SDK answers a request, and routing | `domains/requests.mdx` |
| A domain's log lines, `console` and redaction | `domains/logging.mdx` |
| The OpenAPI document | `domains/openapi-document.mdx` |
| The gateway client and the caller context | `domains/calling-gateways.md` |
| A domain's stacks, permissions and routing | `domains/hosting.mdx` |
| Releasing a domain, the pipeline API and the release worker | `domains/releasing.mdx`, `domains/release-pipeline.mdx` |
| CI, secret scanning, SonarQube, Dependabot | `start/working-in-the-repo.md` |
| Terms | `reference/glossary.md` |
