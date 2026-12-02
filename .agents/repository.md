# Repository rulings and traps

Maintainer decisions and facts that no config file shows. [CONTRIBUTING.md](../CONTRIBUTING.md) owns how checks, releases and workflows work; read it before changing `tooling/`, `.github/` or `testing/`. Plugin rules are in [git-graph.md](git-graph.md) and [antigravity.md](antigravity.md).

## Documentation

- `README.md` is for people who install plugins. A plugin's `README.md` is for people who use that plugin. Build, test, architecture, provenance, SDK and release notes go in `CONTRIBUTING.md` only.
- A plugin's `README.md` is copied into its package and becomes the README of the `<id>` branch. Link from it only to absolute URLs or to files that ship in the package, because a relative link out of the plugin folder is broken there.
- Markdown never triggers a release, except a plugin's `THIRD_PARTY_NOTICES.md`. A README edit reaches installed users with that plugin's next release, so a docs commit can go straight to `main` without publishing anything.
- `docs/` is git-ignored and holds local notes. Tracked files do not link to it.
- README screenshots are deliverables in `.github/screenshots/`. Take them with the Antigravity stand-in, never a real account.

## Release pipeline

- Workflows hold no plugin name. A new plugin is an entry in `tooling/plugins.ts` plus `tooling/plugins/<id>.ts`. A change that needs a plugin's name in a workflow file belongs in the registry instead.
- Tag prefix, branch, artifact folder and archive name derive from the plugin id. Keep them derived; the id validation in `assertPluginId` exists because the id becomes a Git ref.
- A plugin is published only when its package changed. A tooling or workflow change that leaves a package identical publishes nothing, and that is the intended result.
- CI owns every `<id>/v*` tag and every `<id>` branch. For a minor or major release, raise `version` in the plugin's `package.json`.
- Only `git-graph` has `latest: true`, because its README links `releases/latest/download/git-graph.zip`. Every other plugin keeps `latest: false`.
- When the package comparison cannot run, the plugin is released. A comparison failure may never suppress a release or stop another plugin's plan.
- The comparison builds at the previous version, and `resolveReleaseVersion` rejects a version below the source version. That is why a raised `package.json` version skips the comparison instead of running it.
- Third-party actions are pinned by commit SHA with the version in a trailing comment.
- Only the `publish` job in `release-plugin.yml`, and the `release` job in `release.yml` that calls it, have `contents: write`. Building, checks and host tests run with `contents: read`, and a step that runs code from a pull request stays there.
- The Bun version is set in two places that change together: `packageManager` in `package.json` and `.github/actions/setup/action.yml`.

## Verifying a change to tooling or workflows

- Git Graph's package must stay identical unless the change means to alter it. After `git fetch origin`, `SOURCE_SHA=$(git rev-parse HEAD) bun run tooling/release-planner.ts --matrix` must report `package unchanged since git-graph/v...`.
- That command rebuilds a compared plugin at its previous version into `plugins/<id>/dist` and `artifacts/<id>`. Build and package again before a host test.
- Run `actionlint` on workflow changes.
- The publish half (release creation, branch push) runs only on `main`. A pull request proves the build, the checks and the host tests, and nothing about publishing.

## Testing

- No test starts the real Antigravity CLI. Google can suspend an account for wrapper use, so a prompt against a real `agy` runs only when the maintainer asks for it in that session.
- Two guards keep the real CLI unreachable, and both stay: `OPENCODE_ANTIGRAVITY_PATH` points at the stand-in, and the host scenario builds a `PATH` on which `agy` is the stand-in and every folder holding another `agy` is dropped.
- One host-test harness, `testing/scripts/harness.ts`, serves every plugin. In `tooling/test-app.ts stock <id>`, `stock` is the web target, and the host comes from the plugin's `hostTest`. A plugin's checks live in `testing/scenarios/<id>.ts`. A new plugin adds a scenario to that harness.
- Host tests run in temporary `HOME`, XDG and data roots. A check that needs a running OpenChamber starts its own on a free loopback port; the developer's OpenChamber, OpenCode service and global OpenCode config are off limits.
- `testing/hosts.lock.json` pins each host by commit. `stock` (2.1.1) is the oldest OpenChamber Git Graph supports. `stock-current` (2.8.2) exists because Google Antigravity requires OpenChamber 2.8.1 or later, which `stock` cannot cover.
- The runner does not build hosts. It reports `UNAVAILABLE` when `OPENCHAMBER_HOST_SOURCE` has no build. CI builds the host with the Bun version the host's own `package.json` names.
- On a CI runner or a loaded machine, a spawned Bun process can take longer to start than a deadline of tens of milliseconds. A test that waits on a child process waits for a signal from it, such as the stand-in's startup record, and gives startup a budget in seconds.
- Git Graph's hover-card host check and its service tests can time out on a heavily loaded machine. Rerun the test alone before treating it as a regression.
