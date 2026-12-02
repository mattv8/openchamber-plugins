# Developing the plugins

`main` holds the source of every plugin. Each plugin has a distribution branch named after its id (`git-graph`, `antigravity`) that holds its prebuilt package. OpenChamber installs from that branch through a Git URL ending in `#<id>`.

## Build and test

Run `bun install`, then `bun run check` for types and lint and `bun test` for the unit tests.

| Plugin | Build | Package |
| --- | --- | --- |
| Git Graph | `bun run build -- git-graph` | `bun run package -- git-graph` |
| Google Antigravity | `bun run build -- antigravity` | `bun run package -- antigravity` |

Packaging writes `artifacts/<plugin>/<plugin>.zip` and a `SHA256SUMS` file. `bun run validate` checks every plugin's manifest and any packaged output. `bun run build -- --all` builds every plugin. Release archives have the plugin's `package.json` at the ZIP root plus precompiled assets, so nothing builds during installation.

Git Graph uses the published `@openchamber/sdk@2.1.1` contract and requires OpenChamber 2.1.1 or later. Google Antigravity uses `@openchamber/sdk@2.8.2` and requires OpenChamber 2.8.1 or later.

For the Git Graph browser tests, install Chromium with `bunx playwright install chromium`, then run `bun run test:browser`. They cover status-section recovery and repository-scoped mutation guards. `bun run tooling/test-app.ts stock <id>` installs a packed plugin into a real OpenChamber host and runs that plugin's scenario; [testing/README.md](testing/README.md) lists what it needs.

The Antigravity tests run the plugin against a scripted stand-in for the CLI, `plugins/antigravity/tests/fixtures/fake-agent.ts`. Point `OPENCODE_ANTIGRAVITY_PATH` at it to try the plugin without an Antigravity account.

## Releases

Releases are automatic and per plugin. A push to `main` plans each plugin on its own. A plugin's first release goes out as soon as it is on `main`. After that, a plugin is released only when the package that would be published differs from the published one.

The planner first checks which files changed since the plugin's last tag: its source folder, its extra release paths, and the shared build inputs (`tooling/`, `.github/workflows/`, `.github/actions/`, `package.json`, `tsconfig.json` and the lockfile). Markdown files, `docs/` and `.github/screenshots/` never count, except a plugin's `THIRD_PARTY_NOTICES.md`. When something counted, it builds the plugin at the previous version and compares every file with the published `<id>` branch, ignoring the same Markdown files. Identical packages are not released, so a tooling or workflow change publishes nothing unless it changes what ships. A raised version in `package.json` always releases.

For each plugin to release, CI builds and packages it, validates the package, runs its smoke test, records provenance, runs its host test when it has one, and then publishes:

- a GitHub release tagged `<id>/vX.Y.Z` with `<id>.zip`, `<id>.zip.sha256` and `provenance.json`;
- the same verified ZIP contents as a commit on the `<id>` branch, pushed only after the release is published.

A plugin's first release uses the version in its `package.json`. Later releases increment the patch version. Raising the version in `package.json` sets a new minimum for a minor or major release. One plugin's failure does not stop another plugin's release.

A plugin's Git URL works once its first release from `main` has been published, because that release creates the branch.

Each plugin is installed into a pinned OpenChamber host before it is published, and its scenario must pass there. `testing/hosts.lock.json` names the hosts: Git Graph uses `stock` (OpenChamber 2.1.1), and Google Antigravity uses `stock-current` (OpenChamber 2.8.2), where its scenario runs against the scripted stand-in for the CLI. Only Git Graph's releases take GitHub's "latest" badge, so `releases/latest/download/git-graph.zip` stays valid.

The workflows hold no plugin name. `ci.yml` builds every plugin on a pull request, `release.yml` plans and releases on `main`, and both call `build-plugin.yml` once per plugin. `release-plugin.yml` adds the publish job, and `checks.yml` runs the repository-wide tests once.

## Add a plugin

1. Create `plugins/<id>/` with a `package.json` whose `name` is the package name and whose `version` is the first release version. The id is lowercase letters, digits and single hyphens, starts with a letter, and is not `main`, `master` or `head`: it becomes the tag prefix, the branch and the artifact name.
2. Add `tooling/plugins/<id>.ts` with the plugin's build, package, manifest and validation functions. The manifest must honor `RELEASE_VERSION` through `resolveReleaseVersion` in `tooling/version.ts`.
3. Add an entry to `plugins` in `tooling/plugins.ts`: id, display name, package name, source folder, any extra release paths, an optional smoke test, and `latest: false`.
4. For a host test, set `hostTest` to a host in `testing/hosts.lock.json` and add `testing/scenarios/<id>.ts`, registered in `testing/scenarios/index.ts`. A plugin without `hostTest` is published without one.
5. Add the plugin's row to the build table above and to the README.

CI then builds it on pull requests and releases it from `main` under the tag prefix `<id>/v` and the branch `<id>`. No workflow file changes.

## Screenshots

The README screenshots live in `.github/screenshots/`. They were taken in OpenChamber 2.8.2 with a fictional demo repository. The Antigravity replies came from a scripted stand-in for the CLI that returns the model list `agy` 1.5.21 reported.

## Known gaps

Git Graph's original combined workspace view is kept in the source but not exposed; it needs host hooks that OpenChamber does not offer yet, as do per-file diff tabs.

Repository-specific agent guidance lives in [`.agents/`](.agents/).
