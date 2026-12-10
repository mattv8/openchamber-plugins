# OpenChamber plugins

Extensions for [OpenChamber](https://openchamber.dev), the web and desktop interface for OpenCode. Each one installs from **Settings → Extensions** in OpenChamber.

![A session running a Google Antigravity model, with the Git graph in the Work Status panel](.github/screenshots/hero.png)

## Plugins

| Plugin | What it adds | Paste into **Add extension** | Needs |
| --- | --- | --- | --- |
| [Git Graph](#git-graph) | A commit graph in the Work Status panel, with hover cards, changed files and a commit menu | `https://github.com/mattv8/openchamber-plugins.git#git-graph` | OpenChamber 2.1.1 or later, `git` |
| [Google Antigravity](#google-antigravity-preview) (preview) | Google Antigravity models in the model picker, answered by the Antigravity CLI on your computer, and a list of long-running tools in the Work Status panel | `https://github.com/mattv8/openchamber-plugins.git#antigravity` | OpenChamber 2.8.2 or later, the Antigravity CLI |

## Add a plugin

1. In OpenChamber, open **Settings → Extensions** and choose **Add extension**.
2. Paste the value from the table into **Folder, ZIP, or URL** and choose **Add**.
3. OpenChamber lists what the plugin asks for. Choose **Allow and enable**.

<img src=".github/screenshots/install-add.png" width="600" alt="The Add extension dialog with the Git Graph URL pasted in">

A plugin added from a Git URL gets update checks. When a newer version is published, its card in **Settings → Extensions** shows **Update available**. A ZIP never updates; add the newer ZIP to replace it.

OpenChamber's VS Code extension does not load extensions.

## Git Graph

A graph of your project's commits and branches in the Work Status panel, next to the chat.

### Install

Paste this into **Add extension**. It installs the latest release and keeps update checks:

```text
https://github.com/mattv8/openchamber-plugins.git#git-graph
```

Keep `#git-graph` at the end. Without it OpenChamber reads the source branch and stops with "package.json is invalid."

To install a fixed copy without update checks, paste the release ZIP instead:

```text
https://github.com/mattv8/openchamber-plugins/releases/latest/download/git-graph.zip
```

Older versions, checksums and release notes are on the [releases page](https://github.com/mattv8/openchamber-plugins/releases).

OpenChamber then asks you to allow two things. The graph reads your repository with `git`, and looks up GitHub authors with `gh` when it is installed. Author avatars load from `avatars.githubusercontent.com`.

<img src=".github/screenshots/install-allow-git-graph.png" width="472" alt="Allow Git Graph: run a local service that runs git and gh, and load data from avatars.githubusercontent.com">

### Read and act on the graph

Open a session in a project, then expand **Git** in the Work Status panel on the right. The section starts collapsed and only appears when a project is open.

- **Range** in the section header picks which commits to show: **Auto**, **All**, or **Manual**, where you list the branches yourself. The choice is saved per repository on this device. **Refresh** reloads the graph.
- **Hover** a commit to see its author, date, message, change count and branches, with **Copy commit hash**, **Open diff** and, for GitHub remotes, **Open on GitHub**.
- **Click** a commit to list the files it changed. Clicking a file opens the whole commit in OpenChamber's Diff view.
- **Right-click** a commit, or press Shift+F10, for checkout, branch, tag, cherry-pick, revert, merge, rebase and reset. Each action shows your current branch and any uncommitted changes before it runs.

<img src=".github/screenshots/git-graph-hover.png" width="665" alt="Hovering a commit on the feature/budgets branch shows its author, date, message and actions">

<table>
  <tr>
    <td><img src=".github/screenshots/git-graph-files.png" width="315" alt="A clicked commit lists the file it changed"></td>
    <td><img src=".github/screenshots/git-graph-menu.png" width="273" alt="The commit menu: copy SHA, checkout, create branch or tag, cherry-pick, revert, merge, rebase and reset"></td>
  </tr>
</table>

For GitHub remotes, the hover card shows the author's GitHub username and avatar. The plugin asks the GitHub CLI (`gh`) with the login it already has. Without `gh`, it uses GitHub's public API, which cannot see private repositories. Commit messages, branches and changed files never need GitHub.

## Google Antigravity (preview)

Google Antigravity's models appear in OpenChamber's model picker. Each reply comes from the Antigravity CLI (`agy`) running on your computer, with its own sign-in, tools and conversation.

> [!WARNING]
> **Preview.** The plugin's tests run against a scripted stand-in for the CLI, in OpenCode 2.4.3 and 2.4.5 and OpenChamber 2.8.2. With the real CLI and a signed-in account it has run in OpenChamber 2.9.0 with OpenCode 2.4.5. It has not been tried on Windows.
>
> **Google's terms.** Section 6 of [Antigravity's terms](https://antigravity.google/terms) permits running the unmodified CLI through its supported interfaces, such as the Agent Client Protocol behind a third-party UI. This plugin runs only `agy acp` and never reads the CLI's credentials. Google decides how it enforces its terms, and at least one person reported a suspended Antigravity account after using a similar wrapper. The terms say a suspension does not affect the rest of your Google account. Use the plugin at your own risk. It is not made or endorsed by Google.
>
> **Your data.** Google records what you send through the CLI and may use it to improve its products, as those terms describe. Antigravity's own settings control part of that use.

### Before you start

1. [Install the Antigravity CLI](https://antigravity.google/docs/getting-started/).
2. Run `agy` in a terminal once and sign in.

Sign in before you add the plugin. It reads the model list when it loads, so if you sign in later, restart OpenChamber.

### Install

Paste this into **Add extension**. It installs the latest release and keeps update checks:

```text
https://github.com/mattv8/openchamber-plugins.git#antigravity
```

Keep `#antigravity` at the end. Each version is also on the [releases page](https://github.com/mattv8/openchamber-plugins/releases) as `antigravity.zip`, for a fixed copy without update checks.

OpenChamber then asks you to allow it to add a plugin to OpenCode and to read your sessions, which the Long-running tools section needs. The screenshot shows version 0.1, which asked only for the plugin.

<img src=".github/screenshots/install-allow-antigravity.png" width="472" alt="Allow Google Antigravity: add a plugin to OpenCode">

OpenChamber loads the plugin into the OpenCode it runs for you, without a restart.

Updating from 0.1 opens the same approval for the sessions permission. Until you allow it, the extension is paused, and its models are missing from the picker.

If OpenChamber connects to an OpenCode it did not start, or your environment sets `OPENCODE_CONFIG`, the plugin's page in **Settings → Extensions** offers **Add to global config** instead. That writes the plugin into your global OpenCode config. It then runs in every OpenCode on this computer, including the terminal, and stays on while the extension is off. Manage that entry in **Settings → Plugins**.

### Pick a model and work with it

Pick a model under **Google Antigravity** in the model picker. The list comes from your Antigravity account. The screenshots in this section use a demo project and a scripted stand-in for the CLI, which returns the model list that `agy` 1.5.21 reported. Models with several effort levels offer them the same way other models offer thinking levels; without a choice, a turn uses High when the model has it.

<img src=".github/screenshots/antigravity-models.png" width="648" alt="The model picker filtered to Google Antigravity: Gemini 4 Neon, Carbon and Hydrogen, three Orchestrator models, Claude Opus 5.5 and Claude Sonnet 5.5">

Orchestrator entries pair two models. The planner named in brackets plans and reviews the work, and Gemini 4 Hydrogen carries out the searches, edits and test runs. They have no effort levels.

**Settings → Providers** shows a Google Antigravity card that reads **Connected** once the CLI has listed its models. The account there is a reference to the CLI's own sign-in; the plugin stores no key. If you remove the account, the card stays and reads **Not signed in**, and the models keep working. **Disable** in the card's detail view hides Google Antigravity and its models.

The picker shows each model's context size as the CLI reports it. A model the CLI has not answered with yet shows 1M. The Work Status panel shows how full the CLI's context is, up to about three quarters of the window. The plugin stops the reading there because OpenCode would otherwise compact the session, and compacting cannot shrink the CLI's own context. Until the CLI reports a fill for a session, the reading stays near 0%.

The CLI works with its own tools. Its tool calls show in the chat as rows such as **Read**, **Edit** and **Shell**, each with the file or command it worked on. The header above the rows counts every call as a command. When the CLI wants to edit files or run a command, the plugin checks the permission rules your other models use, the way OpenCode checks its own tools; the [plugin's README](plugins/antigravity/README.md#permissions) lists the few differences. A file outside the project first asks for access to its folder, and a command is checked part by part. A rule set to ask shows a prompt, and the CLI waits for your answer.

<img src=".github/screenshots/antigravity-permission.png" width="759" alt="A permission prompt asking to run bun test tests/parse.test.ts, with Deny, Always and Allow once">

A few things work differently from other models:

- The CLI only sees messages you send. Earlier messages from before you switched to Antigravity, subagent results and shell output do not reach it.
- OpenChamber's own agent tools are not available during an Antigravity turn.
- Session titles and compaction summaries are made without a model, so Antigravity never answers them.

The **Long-running tools** section in the Work Status panel lists the project's sessions whose turn has stayed on one tool for a minute or more, such as a long command the CLI runs on its own. Select one to open the session.

The [plugin's README](plugins/antigravity/README.md) covers how a turn works, permissions, where the plugin looks for `agy`, and error messages.

## Remove a plugin

Open **Settings → Extensions**, choose the plugin's card, and choose **Remove**. Removing Google Antigravity leaves the Antigravity CLI installed and signed in. If you used **Add to global config**, OpenCode then lists that entry as a failed plugin until you delete it in **Settings → Plugins**.

## Troubleshooting

- **"package.json is invalid."** The Git URL is missing `#git-graph` or `#antigravity` at the end.
- **No Git section in Work Status.** Open a session in a project. The section is hidden when no project is open.
- **No GitHub names or avatars on hover cards.** Run `gh auth login` on the computer that runs OpenChamber, or check that the repository is public.
- **Google Antigravity is not in the model picker.** Run `agy` in a terminal and fix what it reports, then restart OpenChamber. If you disabled it in **Settings → Providers**, choose **Enable** next to it under **Disabled providers**. The [plugin's troubleshooting list](plugins/antigravity/README.md#troubleshooting) explains each error message.

