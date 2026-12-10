---
title: Releasing packages
description: How the published packages are versioned, how candidates and releases are published, and how a release is prepared.
---

The packages that domains install are published to GitHub Packages, in the `@govuk-once/` scope.
Installing from it needs no AWS credentials, which a domain's repository doesn't hold, and a
workflow publishes to it with its own token. A domain installs them as
[Installing the SDK](/flex-platform/domains/overview/#installing-the-sdk) describes.

Nothing is published unless a release records it. A release is a pull request. `pnpm release`
prepares it, a person reviews it, and once it is merged the pipeline publishes it:

- **The client and the domain SDK:** each one's final, as the release merges.
- **Each gateway's package:** a release candidate as the release merges, so it can be tried. Then
  its final, once platform-prod has deployed the release.

Nothing is published from a laptop. `@repo/release`, in `packages/release`, does all of it. Its
`src/sources.ts` lists what is published:

| Package | Built by | Versioned | Final published |
|---|---|---|---|
| `@govuk-once/flex-gateway-client` | its `build` script, into `dist/` | declared | as the release merges |
| `@govuk-once/flex-domain-sdk` | its `build` script, into `dist/` | declared | as the release merges |
| Each gateway's [client package](/flex-platform/codegen/overview/#the-client-package) | `codegen`, into `.gen/client/package/` | derived | at production |

A gateway's package is listed because it is in `gateways/services/`. Nothing needs to be added.

## Versions

Every version is worked out from what changed, in one of two ways:

- **Declared:** the package's own `package.json` holds the version. Its next release raises the
  last version by a patch, a minor or a major. A person chooses which as they prepare the release,
  and the release writes the new version into the manifest.
- **Derived:** the build writes the major and minor, at patch `0`, and a release sets the patch.
  For a gateway's package, the major is the client's major and the minor is the gateway's latest
  schema number, as [the client package](/flex-platform/codegen/overview/#the-client-package)
  describes. Under the same major and minor, any other change is the next patch. That covers a
  change to codegen's output, to the shared types it bundles, or to its peer range when the client
  has a new release.

A version can also be set by hand in the package's `package.json`, ahead of its last release. The
release then takes it without asking. A gateway's package follows the client to a new major.

The same rules hold below `1.0.0`. A new minor adds and a patch fixes, and neither breaks a caller.
So every gateway package accepts any later client of its major.

### The SDK's range for the client

The SDK names the client as a peer dependency. A domain installs the client itself, and the SDK
and the domain's gateway calls share that one copy.

The range is written by hand in `domains/sdk/package.json`, as `>=min <max`:

Nothing checks the range. In the workspace the SDK uses the client's sources, so its tests always
run against the current client, whatever `min` says.

A change to the SDK can use something new in the client, such as a field on
`GatewayInvocationError`. That change leaves every version alone, and the release that follows it:

1. raises the client by a minor, since the client gained something;
2. sets the SDK's `min` to the client's new version;
3. publishes the client and the SDK together.

Until that release, the SDK still accepts an older client. That is safe, because the SDK never
depends on what a newer client added being there. If an older client leaves a field out, the SDK's
line leaves it out too. The same holds after the release, because the range can't stop a domain
from installing an older client: pnpm warns about a peer outside its range rather than failing.

## The record

`packages/release/releases.json` holds one line per package. Each line holds the package's last
released version and a digest of what was released under it.

The digest covers every file the build writes, and the manifest the package is published under,
less its own version. So the digest shows whether a package has changes that no release holds yet.
It is not taken over a tarball, because gzip output can differ between zlib builds, and a laptop
and a runner must agree.

Only a release changes the record. Two rules hold:

- A recorded version only moves forward.
- A digest never changes while its version stays the same, because a published version can never
  be published again.

The Release check on each pull request refuses a change that breaks either rule.

## Candidates

Only gateway packages have candidates, because only their finals wait: for platform-prod to deploy
the release. A candidate stands in for the final until then. The client and the SDK are only
ever published as finals, because nothing they do depends on a deployment.

A candidate's version is the version its release recorded, followed by `-rc.<n>`. `<n>` is the
number of commits `main` has when the candidate is published. The candidate names the client
version its build names, which is the client's recorded version. If the same release raises the
client, that version is the client's new final, and it is published first.

A recorded version has one candidate. The final is that candidate's files, published again under
the recorded version, so what is published is what was tried.

Candidates go under the `rc` tag, never `latest`, so installing a package without a version never
gives a candidate. A domain that tries one names its exact version.

## Preparing a release

Run the command from the workspace root, on a branch with nothing uncommitted:

```bash
pnpm release          # choose what is released, at a prompt
pnpm release --all    # release everything with unreleased changes
```

The command builds every package and lists them all, grouped as in the table above. Each package
shows the version its release would take, and why. Only a package with changes that no release
holds yet can be chosen. Choosing a group's name chooses every such package in it.

Choosing a package also ticks what the release then needs, in yellow rather than green, with the
reason beside it:

- every package that depends on a released package, because once built again it names the new
  version. Choosing the client ticks every gateway package.
- every package with unreleased changes that a released package depends on, because those changes
  were built into it.

Those stay ticked until nothing chosen needs them. Clearing one does nothing until then.

Next, the command asks how to raise each declared package it releases, unless the package's
manifest already sets a version ahead of the last release. `--all` asks nothing, and raises each
by a patch.

Finally, the command writes the record and each declared package's new version into its manifest.
It prints a table for the pull request's description, which is the release's notes. If it stops
part of the way through, it puts back any manifest it changed.

## Checking a release

Each pull request to `main` runs the Release check, in `.github/workflows/ci-pr-release.yml`. The
check runs on the commit that the pull request's merge would make:

```bash
pnpm exec release verify --base <commit>
```

`verify` compares the record with the base's. If the pull request changes the record, each package
whose entry changed must build as its entry records it. That means the same digest, at a version
its build can be released as. A release prepared against an older `main` must be prepared again.
Because the check runs on the merge, a release that passes it builds on `main` as it records.

## Publishing

The pipeline runs two commands. Nobody runs them by hand:

```bash
pnpm exec release publish    # at merge
pnpm exec release finals     # at production
```

Each reads the registry `.npmrc` names for the scope, with the token in `NODE_AUTH_TOKEN`. That
needs a token that can read packages, and publishing one that can write them. The token is sent
to the registry's own address and no other.

Two jobs in `.github/workflows/main.yml` run them, one each, with the workflow's own token. They share one
queue: only one run publishes at a time, and the others wait their turn, oldest first.

Publishing only moves forward, so an older release is never published after a newer one.

### At merge

`publish` builds every package and asks the registry which versions it holds of each recorded
package. It publishes each recorded version that the registry does not have, each package after
the ones it depends on:

- the client's and the SDK's finals, under `latest`;
- a candidate of each gateway package, under `rc`. It publishes none once a candidate of the
  recorded version is published.

`publish` holds back two kinds of recorded version, and lists each with the reason:

- A version that `main` no longer builds as recorded. Because of the Release check, only later
  changes can cause this. A later release replaces it, and that version is never published.
- A version whose build names a client version that is not published, and is not published first
  by the same run. That client version is either one passed over as above, or one set ahead of
  its release.

`publish` needs the whole history to count commits, so it refuses a shallow clone.

The Publish job runs it for each push to `main`, once the quality checks pass.

- Only the run for `main`'s newest commit publishes. A run whose commit `main` has moved past
  publishes nothing.
- Each run publishes whatever the registry is missing. So the run for the newest commit publishes
  what the runs before it passed over, and a run that failed part of the way through can run
  again.

### At production

The Publish at production job runs once a commit has
[deployed to platform-prod](/flex-platform/infrastructure/deploying/) in full. It runs `finals` on
that commit. So a gateway's new minor is never published before the whole pipeline has deployed
its schema.

The job waits for the stage's deploy, not for an environment to list the gateway. So a final is
published whichever of platform-prod's environments deploy the gateway, and a domain can install a
gateway's package before the production environment has that gateway.

`finals` builds nothing. For each version the commit's record holds that has a candidate and no
final, it:

1. downloads the candidate, the oldest if the version has more than one;
2. checks that its files have the digest the record holds;
3. publishes the same files under the recorded version, as `latest`.

So the final does not depend on what `main` builds by then.

If the candidate's files do not have the record's digest, `finals` fails, and publishes nothing
from it. The registry then holds something no release recorded, or something has changed it, and a
person finds out which.

`main` has often moved past the commit, so the job does not wait for `main`'s newest. `finals`
skips a version, and lists it with the reason, when:

- **`main`'s record no longer holds it.** `finals` fetches `main` and reads its record as it is
  then. A later release has replaced the version, and that release's final is published once its
  own commit reaches platform-prod.
- **No candidate of it is published.** The next run at merge publishes the candidate, and the next
  at production the final.

If a release never reaches platform-prod, it publishes no final for its gateways. Its candidates
are all it leaves. A later release takes the next version, so a gateway package's finals can skip
a version.
