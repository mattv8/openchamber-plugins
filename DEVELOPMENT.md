# Developing the plugins

`main` holds the source of every plugin. The `git-graph` branch holds the prebuilt Git Graph package that OpenChamber installs from a Git URL.

## Build and test

Run `bun install`, then `bun run check` for types and lint and `bun test` for the unit tests.

| Plugin | Build | Package |
| --- | --- | --- |
| Git Graph | `bun run build -- git-graph` | `bun run package -- git-graph` |
| Google Antigravity | `bun run build -- antigravity` | `bun run package -- antigravity` |

Packaging writes `artifacts/<plugin>/<plugin>.zip` and a `SHA256SUMS` file. `bun run validate` checks both manifests and any packaged output. Release archives have the plugin's `package.json` at the ZIP root plus precompiled assets, so nothing builds during installation.

Git Graph uses the published `@openchamber/sdk@2.1.1` contract and requires OpenChamber 2.1.1 or later. Google Antigravity uses `@openchamber/sdk@2.8.2` and requires OpenChamber 2.8.1 or later.

For the Git Graph browser tests, install Chromium with `bunx playwright install chromium`, then run `bun run test:browser`. They cover status-section recovery and repository-scoped mutation guards. `bun run test:app:stock` and `bun run test:app:electron` install the packed plugin into a real OpenChamber host; [testing/README.md](testing/README.md) lists what they need.

The Antigravity tests run the plugin against a scripted stand-in for the CLI, `plugins/antigravity/tests/fixtures/fake-agent.ts`. Point `OPENCODE_ANTIGRAVITY_PATH` at it to try the plugin without an Antigravity account.

## Releases

Git Graph releases are automatic. A change to plugin code or build inputs on `main` runs verification, builds the ZIP, tests it in the pinned OpenChamber host and publishes a tagged GitHub release. The first release used the package's starting version; later releases increment the patch version. Raising the source package version sets a new minimum for a minor or major release.

Tags use `git-graph/vX.Y.Z`. Each release includes `git-graph.zip`, a SHA-256 checksum, build provenance and release notes. After publication, the same verified ZIP contents are committed to the `git-graph` branch, which is updated only after the release checks pass. Changes to Markdown files and `docs/` do not trigger a release.

Google Antigravity has no release workflow or distribution branch yet. Users build it from source.

## Screenshots

The README screenshots live in `.github/screenshots/`. They were taken in OpenChamber 2.8.2 with a fictional demo repository. The Antigravity replies came from a scripted stand-in for the CLI that returns the model list `agy` 1.5.21 reported.

## Known gaps

Git Graph's original combined workspace view is kept in the source but not exposed; it needs host hooks that OpenChamber does not offer yet, as do per-file diff tabs.

Repository-specific agent guidance lives in [`.agents/`](.agents/).
