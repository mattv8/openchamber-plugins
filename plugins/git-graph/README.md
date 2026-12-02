# Git Graph plugin

A graph of your project's commits and branches in OpenChamber's Work Status panel, with hover cards, changed files and a commit menu. It needs OpenChamber 2.1.1 or later and `git`. It adds one section to Work Status, with no rail panel and no page.

## Install

For Git-based update checks, choose **Settings → Extensions → Add** in OpenChamber and enter:

```text
https://github.com/mattv8/openchamber-plugins.git#git-graph
```

The `git-graph` branch contains the precompiled plugin at its root. Keep the branch suffix: `main` is the source workspace, not an installable extension. OpenChamber checks the stored branch for updates; use its extension update controls to apply them. It does not automatically install updates in the background.

Alternatively, [download the latest Git Graph ZIP](https://github.com/mattv8/openchamber-plugins/releases/latest/download/git-graph.zip) and select it in the Add dialog. Choose the **`git-graph.zip` asset**, not GitHub's “Source code” archive. ZIP installs do not retain a Git origin for branch-based updates. Both methods install the same precompiled package without building it on your machine.

[Tagged releases](https://github.com/mattv8/openchamber-plugins/releases) include checksums, source provenance, and version-specific downloads.

Allow the Git service and GitHub avatar origin on the extension's settings card. The service declares `git` and `gh`; avatars load from `https://avatars.githubusercontent.com`. Open Work Status to find **Git**. The section starts collapsed and appears only when a project is open.

- **Range and Refresh** sit in the section header. Manual mode lists branches to include in the body.
- **Hover** a commit to see its author, message, change counts and refs in a card beside the graph. The card offers Copy SHA, Open diff and, for GitHub remotes, Open on GitHub.
- **Click** a commit to list its changed files. A file opens the whole commit in OpenChamber's Diff view.
- **Right-click** a commit, or press Shift+F10, for checkout, branch, tag, cherry-pick, revert, merge, rebase and reset. Each action shows the current branch and uncommitted changes before it runs. If the card closes while Git is running, the section reports the outcome when it can and never repeats the operation.

Graph colors follow the theme's syntax colors. Range choices are saved per repository on this device.

For GitHub remotes, hover cards look up the commit author through the GitHub CLI (`gh`) using its existing login. If the CLI is missing or unauthenticated, the service tries GitHub's public API, which cannot read private repositories and has a lower rate limit. The plugin saves usernames and small avatar images on the OpenChamber server for 24 hours per author email, including confirmed “no linked account” results. The cache survives restarts and holds up to 100 authors within a 1 MiB budget; older entries may expire sooner when it fills. Failed profile lookups retry after a minute. Unavailable authors and failed images keep the initials fallback. The plugin never reads or displays the CLI's token. Local commit messages, statistics and changed files remain available independently of GitHub.

Extensions are supported in OpenChamber web and desktop. VS Code and mobile do not load this plugin.

