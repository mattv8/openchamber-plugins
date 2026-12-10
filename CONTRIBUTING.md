# Contributing

`main` holds the source of every plugin. CI builds each plugin and publishes its package to a branch named after the plugin's id (`git-graph`, `antigravity`). OpenChamber installs from that branch through a Git URL ending in `#<id>`. CI owns those branches and every tag, so nothing is committed or tagged there by hand.

## Check a change

```sh
bun install
bun run check              # types and lint
bun test                   # unit tests
bun run build -- <id>      # or --all
bun run package -- <id>    # writes artifacts/<id>/<id>.zip, with package.json at the ZIP root
bun run validate           # manifests and packaged output
```

CI uses Bun 1.4.2, the version `package.json` names. A package holds prebuilt files only, so nothing builds when a user installs it.

- **Antigravity tests never start the real CLI.** They run a scripted stand-in, `plugins/antigravity/tests/fixtures/fake-agent.ts`. Set `OPENCODE_ANTIGRAVITY_PATH` to that file to try the plugin without an Antigravity account.
- **Git Graph's browser tests** (`bun run test:browser`) need `bunx playwright install chromium` first.
- **Host tests** install a packed ZIP into a real OpenChamber at a pinned commit and run the plugin's scenario: `bun run tooling/test-app.ts stock <id>`. Here `stock` means the web app; the host version comes from the plugin's `hostTest` in the registry. They need a host build and an OpenCode binary that you supply; [testing/README.md](testing/README.md) lists them. CI runs both host tests on every pull request. Antigravity's takes about 11 minutes, because CI builds OpenChamber 2.8.2 from source each time.

## Releases

A push to `main` plans each plugin on its own. Nobody tags a release or raises a patch version by hand.

- **First release.** A new plugin is released as soon as it is on `main`, at the version in its `package.json`. That release creates the `<id>` branch, so the plugin's Git URL does not work before it.
- **Later releases.** A plugin is released only when the package that would ship differs from the published one. The planner looks at what changed since the plugin's last tag: its source folder, its `releasePaths`, and the shared build inputs (`tooling/`, `.github/workflows/`, `.github/actions/`, `package.json`, `tsconfig.json`, the lockfile). When something changed, it builds the plugin at the previous version and compares every file with the `<id>` branch. An identical package is not released.
- **Markdown never releases.** The planner skips `.md` files, `.agents/` and `.github/screenshots/`, and the package comparison skips `.md` files. A plugin's `THIRD_PARTY_NOTICES.md` is the one exception in both. A plugin's `README.md` ships inside its package, so an edit to it reaches users with that plugin's next release.
- **Versions.** The patch number increments on its own. For a minor or major release, raise `version` in the plugin's `package.json`. A raised version always releases.
- **What is published.** A GitHub release tagged `<id>/vX.Y.Z` with `<id>.zip`, `<id>.zip.sha256` and `provenance.json`, then the same ZIP contents as a commit on the `<id>` branch. The branch is pushed only after the release is published.
- **"Latest" badge.** Only Git Graph's releases take it, so `releases/latest/download/git-graph.zip` stays valid. Every other plugin sets `latest: false`.
- **Failures are per plugin.** One plugin's failed build or host test does not stop another plugin's release.

To see what a push would release, run `git fetch origin` and then `SOURCE_SHA=$(git rev-parse HEAD) bun run tooling/release-planner.ts --matrix`. When it compares packages it rebuilds the plugin at its previous version, so build again before you package or run a host test.

## Workflows

No workflow names a plugin. They read the registry in `tooling/plugins.ts`, which derives the tag prefix, branch, artifact folder and archive name from the plugin's id.

| File | Runs |
| --- | --- |
| `ci.yml` | On a pull request: builds every plugin and runs the repository checks |
| `release.yml` | On `main`: plans, then releases each planned plugin |
| `build-plugin.yml` | Once per plugin: build, package, validate, smoke test, provenance, host test |
| `release-plugin.yml` | `build-plugin.yml`, then the publish job |
| `checks.yml` | Once per run: `bun test`, `bun run check`, the browser tests |

## Add a plugin

1. Create `plugins/<id>/` with a `package.json` whose `name` is the package name and whose `version` is the first release version. The id is lowercase letters, digits and single hyphens, starts with a letter, has at most 40 characters, and is not `main`, `master` or `head`.
2. Add `tooling/plugins/<id>.ts` with the plugin's build, package, manifest and validation functions. The manifest must take its version from `resolveReleaseVersion` in `tooling/version.ts`, which reads `RELEASE_VERSION`.
3. Add an entry to `plugins` in `tooling/plugins.ts` with `latest: false`. `releasePaths` lists folders outside the plugin that affect its package, and `smoke` is an optional check of the packed files.
4. For a host test, set `hostTest` to a host in `testing/hosts.lock.json` and add `testing/scenarios/<id>.ts`, registered in `testing/scenarios/index.ts`. A plugin without `hostTest` is published without one.
5. Add the plugin to the table in [README.md](README.md).

No workflow file changes.

## Plugin notes

### Git Graph

- It uses `@openchamber/sdk@2.1.1` and requires OpenChamber 2.1.1 or later. From the SDK it uses `setHeight`, `openCommit`, status-section header controls, device-scoped storage, syntax theme tokens and anchored popovers.
- The graph algorithm, the SVG renderer and the hover card are ports from OpenChamber PR #3008. [`plugins/git-graph/src/panel/original/README.md`](plugins/git-graph/src/panel/original/README.md) records what was copied and what changed.
- The panel never runs Git. It calls the plugin's own loopback service through the versioned schemas in `src/shared/protocol.ts`. The service validates every request, serializes writes per common Git directory, and reconciles a timed-out mutation before retrying it.
- The package contributes one Work Status section, with no rail panel and no page. The original combined workspace view stays in the source, unexposed, until OpenChamber offers the host hooks it needs. Per-file diff tabs wait on the same hooks.
- A build produces the panel bundle, the status-section HTML and CSS, the Node service and the release manifest.

### Google Antigravity

- It uses `@openchamber/sdk@2.8.2` and requires OpenChamber 2.8.2 or later.
- It is an extension that ships an OpenCode plugin through `contributes.opencodePlugin`, and one Work Status section, Long-running tools. It has no page and no service process.
- A build produces the OpenCode plugin bundle (`dist/plugin/`), the section's HTML and browser bundle (`dist/status/`), and the release manifest. Only the OpenCode plugin bundle goes through the import checks, since it runs inside OpenCode; the section's bundle runs in OpenChamber's sandboxed frame.
- Its host test runs in OpenChamber 2.8.2 against the stand-in, with a `PATH` on which `agy` resolves to the stand-in.
- `@opencode/core` is a pinned dev dependency for two things only: the bundle includes its shell scanner (`@opencode/core/shell/scan`), and `tests/permission/shell-scan.test.ts` compares the plugin's port of the scanner's wrapper with the real one. It makes a fresh install about 300 MB larger; nothing else from it ships. When moving the pin to the OpenCode version the plugin targets, run `bun test plugins/antigravity/tests/permission plugins/antigravity/tests/acp/permission.test.ts`, then compare OpenCode's `src/file-access.ts` and `src/permission/policy.ts` with the ports in `plugins/antigravity/src/plugin/permission/`, and its `src/shell/permissions.ts` with the request planner in `plugins/antigravity/src/plugin/acp/permission.ts`.

## Screenshots

The README screenshots live in `.github/screenshots/`. They were taken in OpenChamber 2.8.2 with a fictional demo repository. The Antigravity replies came from a scripted stand-in for the CLI that returns the model list `agy` 1.5.21 reported.

## Agent guidance

Rules for coding agents, and the reasons behind several choices above, are in [`.agents/`](.agents/).
