---
title: Working in the repo
description: Commands, setup and conventions for contributors.
---

Use Node 26 (`.nvmrc`) and the pnpm version pinned in the root `package.json`. Turborepo runs the
package tasks.

```bash
pnpm install          # link the workspace and install dependencies
pnpm lint             # eslint, all packages
pnpm typecheck        # tsc --noEmit (astro check for the site), all packages with a typecheck script
pnpm codegen          # generate gateway validators, Lambda bundles and call contracts
pnpm schemas          # bring each gateway's schemas up to date with its upstream; by hand, never in CI
pnpm fixtures         # write a mock fixture for each gateway operation that has none; by hand
pnpm release          # prepare a release of the published packages; by hand
pnpm test             # vitest run, all packages, one for every two cores, two workers each
```

Run one package's script with `pnpm --filter <name> <script>`. For example:

```bash
pnpm --filter @repo/gateway-service-udp codegen
```

The CDK app synthesizes one stage at a time. See
[Infrastructure](/flex-platform/infrastructure/overview/).

Use pnpm and the existing scripts. When a tool has no package script, use `pnpm exec`. Do not use
`npx`, `npm`, `yarn` or `pnpx`.

## Things to know

- TypeScript is strict, and also turns on `noUncheckedIndexedAccess` and
  `exactOptionalPropertyTypes`. An indexed read may be `undefined`, and an optional property
  cannot be set to `undefined` explicitly.
- Vitest runs with `globals: false`, so import `describe`, `it` and `expect` in every test file.
- Each package's test run has a temporary directory of its own, which `tmpdir()` gives, and deletes
  it when the run ends, fails or is interrupted.
- Dependency versions are pinned exactly (`savePrefix: ""`). pnpm refuses any release less than
  seven days old.
- pnpm also refuses a release published with weaker proof of its origin than an earlier one, such as
  no provenance where there was some, and a dependency's own dependency on a git or tarball source.

## No library build step

Library packages are never compiled on their own. Workspace packages export their `.ts` sources,
and resolve to each other's sources. Vitest, esbuild and tsx use the sources as they are. So
typecheck and tests see a change to a dependency immediately, and no task waits on another
package.

Codegen emits validators and call contracts, then bundles the generated entry point with esbuild.
So a gateway that can't be bundled fails generation. The documentation site has its own Astro
build.

There are two exceptions:

- **The gateway client and the domain SDK** are built, because domains install them. Each one's
  `build` script bundles it into `dist/`, and a [release](/flex-platform/start/releasing/) publishes
  it. In the workspace each resolves to its sources like every
  other package, and no task waits on the build.
- **The CDK app's tests** wait on the codegen of each gateway package the app depends on, because a
  gateway's stack deploys the bundle that codegen writes. Synth runs outside Turborepo. If a bundle
  is missing, it stops with a message to run `pnpm codegen`.

Git ignores generated artifacts: `.gen/`, `dist/`, `.turbo/`, `cdk.out/` and `coverage/`.

## The documentation site

This site lives in `docs/` and is built with Astro and Starlight.

```bash
pnpm --filter @repo/docs dev      # serve with live reload
pnpm --filter @repo/docs build    # build to docs/dist/, failing on a broken internal link
```

Internal links include the site's base path, `/flex-platform/`. A pull request that changes
`docs/` builds the site. A merge to `main` publishes it to GitHub Pages.

## Checks on a pull request

Each pull request to `main` runs these, in `.github/workflows/`. Changing a pull request's base to
`main` runs them all again, and so does editing its title or description:

| Check | What it does |
|---|---|
| Quality Checks: Hygiene | Passes when each of the next four does, so it stands for them all. |
| Quality Checks: Secret scan | Scans the whole history of the commit it checks for secrets with gitleaks, never another branch's. |
| Quality Checks: Lint, Type check and Test | Run side by side, each on a runner of its own: `pnpm lint`, `pnpm typecheck`, and `pnpm codegen` then `pnpm test`. |
| Quality Checks: SonarQube | Runs the tests with coverage and scans the code, and fails on the quality gate. |
| Dependency Review | Fails on a dependency the pull request adds or changes, for development or at runtime, with a known advisory of high severity or above. |
| Validate PR Title | Holds the title to the [format](/flex-platform/start/conventions/#finishing-a-change). |
| Schema History | Refuses a change to a merged schema version. See [Schemas and versions](/flex-platform/gateways/schemas/). |
| Release | Checks the release record. See [Checking a release](/flex-platform/start/releasing/#checking-a-release). |
| Documentation | Builds the site, when the pull request changes `docs/`. |

gitleaks uses its default rules. `.gitleaks.toml` lets one kind of value through: `SYNTHETIC`,
alone or followed by groups of capitals and digits joined with `_`, such as `SYNTHETIC_API_KEY`.
A test that needs a stand-in secret, such as one proving a payload log leaves it out, uses a value
of that form. Any other value that looks like a secret fails the check.

SonarQube's settings are in `sonar-project.properties`. They say what counts as source and as
test, what is left out of coverage, and which rules are ignored, each with its reason beside it. If
SonarQube flags a line that is right as written, the line carries `// NOSONAR` and the reason.

The jobs that check code share a cache of the packages pnpm downloads. The jobs that plan a deploy,
deploy or publish packages don't use it: each downloads what it installs from the registry, and
pnpm checks it against the lockfile.

Dependabot proposes updates weekly, for npm packages and GitHub Actions, once a release is seven
days old, the same age pnpm requires. Patch and minor updates come grouped in one pull request.

## Rules for changing the code

[Conventions](/flex-platform/start/conventions/) covers where code belongs, what to test and how to
keep these docs. [Design constraints](/flex-platform/reference/design-constraints/) lists the
boundaries whose violation goes unnoticed. Both apply to every change.
