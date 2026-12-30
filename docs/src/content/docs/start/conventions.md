---
title: Conventions
description: The rules for changing the code, the tests and these docs.
---

These rules apply to every change, alongside the
[design constraints](/flex-platform/reference/design-constraints/). Work within the scope of the
change you are making.

## Code

- Code lives here:

  | Where | What |
  |---|---|
  | `packages/config/` | The shared TypeScript, ESLint and Vitest configuration, and rolldown's, for the packages a release publishes |
  | `packages/lib/` | Two sets of generic functions, `@repo/utils` and `@repo/cloudfront-js-utils`. `@repo/platform-contract`, which holds what the sections agree on between them. `@repo/key-tables`, which writes and reads the tables a kind of key is kept in. `@repo/jwt-verifier`, which checks an issuer's tokens |
  | `packages/functions/` | `@repo/cloudfront-function`, which builds a CloudFront Function and holds what is particular to one, such as its event's types. `@repo/lambda-function`, which does the same for a Lambda function the platform deploys: its build, the role's credentials, the fields its log lines take from Lambda's context, and the types of a function URL's event and result |
  | `packages/release` | `@repo/release`, which releases the published packages |
  | `gateways/` | Gateway code. What gateways share is in `gateways/shared/` |
  | `frontdoor/` | Frontdoor code. What its functions share is in `frontdoor/shared/` |
  | `shared/` | The shared account's code: the pipeline API, the release workers and the CloudFront Function in front of the API. What they share is in `shared/common/` |
  | `domains/` | The domain SDK, in `domains/sdk`, the GitHub actions a domain's pipeline releases with and asks what a release would do with, in `domains/release-action`, and the one it tests the deployed domain with, in `domains/test-action`. A domain's own code is in its team's repository |
  | A section's own `infra/`, such as `frontdoor/infra` | That section's CDK constructs. The shared account's are in `shared/infra` |
  | `infra/constructs` | Constructs every section uses |
  | `infra/app` | The CDK app |

  Neither set of generic functions depends on another workspace package, nor does
  `@repo/platform-contract`, and a test holds each to that, so any package can use them. A
  section's `infra/` never imports another section's. Only
  `infra/app` joins them, and lint refuses anything else. See
  [Infrastructure](/flex-platform/infrastructure/overview/).
- `@repo/utils` exports one function per module. Each is imported by its own path, such as
  `@repo/utils/sorted-entries`, so a consumer takes only what it uses. Export a module once
  something outside the package uses it. Code only the package uses lives under `src/internal/`,
  which the package's exports refuse. `@repo/cloudfront-js-utils` is exported the same way.
- A generic function that a CloudFront Function uses lives in `@repo/cloudfront-js-utils`,
  whoever else uses it. Every function there runs in the `cloudfront-js` runtime as well as in
  Node, and lint holds the whole package to
  [what that runtime has](/flex-platform/frontdoor/cloudfront-function/#building-the-function).
  A function nothing in that runtime uses lives in `@repo/utils`.
- A package that builds a function exports its build as `./build`, and what the function shares
  with the infrastructure that deploys it, such as its config's type, as `.`. No function's package
  depends on another's. What two functions share, such as the form of a message or a table they
  both use, lives in their section's shared package: `frontdoor/shared` or `shared/common`.
- What one section sets and another reads lives in `@repo/platform-contract`, written once: a
  header's name, the methods the platform serves, the form of a key's ID, the caller token's
  lifetime, algorithm and claims, the name of the input field that carries a request's body, and
  the alias a release moves and a domain's API invokes. No section imports another's packages for
  them, and none writes a copy. The package is exported one module per path, as `@repo/utils` is,
  and lint holds all of it to the `cloudfront-js` runtime, since a CloudFront Function reads it.
  The release action, which has no build step, writes out the two header names it uses, and a test
  holds them to the package's.
- Sort with `sortedNames` and `sortedEntries` from `@repo/utils`. They order by code unit, which
  gives the same result on every machine. `localeCompare`, which linters suggest for sorting
  "alphabetically", depends on the runtime's locale and ICU data. Generated files, the digests
  taken over them, and the canonical payload a secure envelope is built from must all come out the
  same every time.
- Never assert that a value is there with `!`: lint refuses it. Check for it, and throw or
  answer differently when it is missing. A map lookup under a key the code built the map to hold
  uses `heldValue` from `@repo/utils`, which throws for a missing key. A test uses `assert` from
  Vitest, which fails the test and narrows the type.
- A test checks a type it can check rather than casting to it:
  `assert.instanceOf(err, GatewayError)`, not `err as GatewayError`, and
  `assert.isFalse(response.ok)` before reading an error envelope. A cast passes whatever the value
  is, so the test fails later, or not at all.
- Each package owns its configuration and extends the shared tooling. Only add a root-level tool
  configuration when the tool requires one, with a comment saying why.
- Every package extends the one TypeScript base, `base.json`: strict, no emit. The documentation
  site is the exception: it extends Astro's strict base, and turns on `noUncheckedIndexedAccess`
  and `exactOptionalPropertyTypes` as `base.json` does.
- ESLint provides these presets:
  - `base`.
  - `driver`, for drivers. Drivers own transport access.
  - `service`, for code that reaches an upstream only through a driver: each gateway's package
    under `gateways/services/`, and the runtime. It blocks common network globals and builtin
    imports, but it doesn't fully enforce network isolation, so review transport access too. The
    runtime's one exception is the module that hands a schedule's script `fetch`. `noNetwork` gives
    the same rules for part of a package. A driver outside its `runtime/`, and codegen outside the
    one module that fetches a description, are held to them.
  - `cloudfrontFunction`, for code that runs in the CloudFront Functions runtime. It refuses what
    that runtime lacks, and names the packages the code may import.
  - `infraConstructs`, for `infra/constructs`, and `sectionInfra("<prefix>")`, for a section's
    `infra/`. Together they hold the infrastructure's imports to one direction, dynamic imports
    included, and refuse a relative path that leaves the package. The argument is the
    prefix of the section's package names, such as `"frontdoor"` for `@repo/frontdoor-*` and
    `"gateway"` for `@repo/gateway-*`.

  In code under `service`, `cloudfrontFunction` or an infrastructure preset, an `eslint-disable`
  comment does nothing. An exception goes in the package's `eslint.config.ts`. The gateway runtime
  turns the comments back on there, and marks each of its exceptions on its own line. A test holds
  each package under `gateways/services/`, and each infrastructure package but the app, to its
  preset.
- Every environment variable the platform defines starts with `FLEX_`, such as
  `FLEX_UPSTREAM_TARGET` and `FLEX_ENVIRONMENT`, so it reads as the platform's and never collides
  with one that AWS, a library or a domain's own code defines. A variable AWS sets, such as
  `AWS_REGION`, keeps its own name.
- Check installed dependencies and their APIs before using them.
- Do not commit generated artifacts. Git ignores them: see
  [No library build step](/flex-platform/start/working-in-the-repo/#no-library-build-step).
- Infrastructure follows the rules in [Infrastructure](/flex-platform/infrastructure/overview/):
  only config differs between stages, construct IDs are a contract, and stacks are wired together
  by names derived from config.
- Publishable packages use the `@govuk-once/` scope. Registry configuration is in `.npmrc`. A
  package is published only by a release, which `packages/release/src/sources.ts` lists it for.
  A package a release doesn't publish is `private`. A gateway's package is too, because a release
  publishes the package codegen generates for it. See
  [Releasing packages](/flex-platform/start/releasing/).

## Tests

- Test the libraries, not each gateway. Generation, bundling and dispatch are covered against the
  fixture gateway in `gateways/shared/codegen/test/`. A gateway package tests only its own custom
  handlers, because there will be many gateways and a deployment is what exercises each one.
- Test literal operation-key inference at the type level. Widening it to `string` loses
  information that codegen and handler authors need.
- Every test makes an assertion that lint can find. `sonarjs/assertions-in-tests`, the same check
  as SonarQube's S2699, refuses a test with none. It counts `expect`, `expectTypeOf` and the CDK
  assertions, but not `assert` from Vitest. So a test that only narrows a value with `assert`
  also says what it expects with `expect`.
- A CDK test calls `Template.fromStack` itself, and a helper returns the stack. Lint and SonarQube
  find a test's assertions by following `template` back to that call. A template that comes out of
  a helper, returned or destructured, reads as a test with no assertions.

## Finishing a change

- A change is done when `pnpm lint`, `pnpm typecheck`, `pnpm test` and `pnpm codegen` pass. If it
  changes `docs/`, `pnpm --filter @repo/docs build` must pass too: it is the only check that finds
  a broken link. A pull request also runs a secret scan, SonarQube's quality gate and a dependency
  review. See [Checks on a pull request](/flex-platform/start/working-in-the-repo/#checks-on-a-pull-request).
- A pull request's title is `FLEX-<number> <type>(<scope>)?: <description>`, such as
  `FLEX-123 feat: add udp gateway`. The type is one of `feat`, `fix`, `chore`, `docs`, `style`,
  `refactor`, `test`, `perf`, `ci`, `build` or `revert`, with `!` after it for a breaking change.
  CI refuses any other title.

## Documentation and comments

These docs are the source of truth for how the platform works and the rules for changing it.
Before you change an area, read its page. If your change alters the behaviour a page describes,
update the page in the same change.

Describe implemented behaviour and the reasoning needed to maintain it. Only include proposed
changes when they explain an existing design constraint. Label them clearly, and review their
relevance and security implications before publishing.

The planned parts of the platform are described in [The platform](/flex-platform/start/platform/)
and in the Frontdoor and Domains sections. Label each one as planned, and give none a schedule.
Describe only what has been decided about them. Keep the limitations people need to use the code
safely. Never imply that an unimplemented control provides protection.

This repository is public. Anything its code shows can be described in these docs in full: leaving
it out hides it from nobody, and only makes it harder to find.

Never commit a secret value, such as a key, a token, a password or any other credential, in code,
configuration or these docs.

"Gateway" always means the egress Lambda this repository generates. Name Amazon API Gateway in
full, as "API Gateway" at the least, so the two are never confused.

Say a thing once. Describe each behaviour on the page for its area, and link to it from elsewhere
instead of repeating it. Internal links include the site's base, `/flex-platform/`, and the build
fails on a link that points nowhere.

Keep comments close to the code they explain. Prefer a short explanation of a constraint or a
non-obvious decision over a roadmap, a deployment narrative or a repeat of these docs.
