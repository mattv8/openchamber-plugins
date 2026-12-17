# Google Antigravity provider

Google Antigravity models appear in OpenChamber's model picker. Each turn runs through the Antigravity CLI on your computer.

## Terms and risk

Section 6 of [Antigravity's terms](https://antigravity.google/terms) permits running the unmodified CLI through supported interfaces, such as the Agent Client Protocol behind a third-party UI. This extension runs only `agy acp`, never reads the CLI's credentials and never calls Google's APIs itself.

Google decides how it enforces its terms. At least one user reported a suspension for an ACP wrapper after the terms changed. Use this extension at your own risk.

Antigravity and its mark are Google's. This extension is not affiliated with or endorsed by Google.

## Status

The extension's tests run against a scripted stand-in for the CLI inside OpenCode 2.4.3 and 2.4.5. They cover streaming, tool rows, permission prompts, interrupt, restart and resume. With the same stand-in, it installs from the ZIP into OpenChamber 2.8.2, where its models, tool rows, permission prompts and Providers card appear. With the real CLI and a signed-in account, it has run in OpenChamber 2.9.0 with OpenCode 2.4.5: choosing models and effort, replies, reads, edits and commands inside and outside the project, permission prompts, feedback on a denied command, stop and resume, and the Providers card. It has not been run on Windows.

The Long-running tools section mounts in OpenChamber 2.8.2's Work Status panel with its empty state. Its rows, opening a session from a row, and the keyboard were checked only against a simulated host.

## Requirements

- OpenChamber 2.8.2 or later. The plugin has been tested with OpenCode 2.4.3 and 2.4.5.
- The Antigravity CLI installed and signed in.
- OpenChamber starts OpenCode itself, which is the default. If OpenChamber connects to an OpenCode it did not start, the extension's entry in **Settings → Extensions** offers **Add to global config**. This loads the plugin into that OpenCode when it runs on the same machine.

## Install

In **Settings → Extensions → Add extension**, paste this Git URL and choose **Add**:

```text
https://github.com/mattv8/openchamber-plugins.git#antigravity
```

Keep `#antigravity` at the end: that branch holds the prebuilt package. Choose **Allow and enable** to let it add a plugin to OpenCode and read your sessions for the Long-running tools section. OpenChamber checks that branch for updates and shows **Update available** on the extension's card. Updating from 0.1 opens the approval again for the sessions permission. Until you allow it, the extension is paused and its models are missing from the picker.

Each version is also on the [releases page](https://github.com/mattv8/openchamber-plugins/releases) as `antigravity.zip`. A ZIP install does not update.

In enterprise mode, the extension installs only from a repository your administrator listed.

## First run

1. [Install the Antigravity CLI](https://antigravity.google/docs/getting-started/).
2. Run `agy` in a terminal and sign in.
3. Restart OpenChamber.
4. Open a new session and choose a Google Antigravity model.

## Connection in Settings

Once the CLI has listed its models, **Settings → Providers** shows a Google Antigravity card that reads **Connected**, with one account marked **External credentials**. That account is a reference to the CLI's own sign-in. The plugin stores no key or token and never reads the CLI's credentials.

- If the CLI reports that it is not signed in, the card reads **Sign in again** and tells you to run `agy`. It returns to **Connected** after the CLI next lists its models. A Providers page that is already open shows the change when you reopen it.
- If you remove the account, the card stays and reads **Not signed in**, and the models keep working, because the CLI has its own sign-in. The plugin does not connect again on its own. To connect it again, open the card and choose **Connect**.
- **Disable** in the card's detail view hides Google Antigravity and its models. **Enable** under **Disabled providers** brings them back.
- Until the CLI has listed its models for the first time, Google Antigravity has no card. Run `agy` in a terminal, sign in, then restart OpenChamber.

## Choose a model and effort

Models come from your account. Effort levels are variants ordered from minimal to max. If you choose no level, a turn uses High when the model offers it. Models with one level show it in the name.

Orchestrator models pair two models in one conversation. The planner named in brackets (Neon, Carbon or Argon) plans and reviews the work, and Gemini 4 Hydrogen carries out the searches, edits and test runs. They have no effort levels. Google's [model guide](https://antigravity.google/docs/models) describes them.

## Context size

Each model declares the context window the CLI reports for it. Until a model's first turn, it declares 1,000,000 tokens.

OpenChamber's context reading follows the fill the CLI reports. It stops at about three quarters of the smallest window any Antigravity model declares. Above that, OpenCode would compact the session, which replaces its history with a local summary and cannot shrink the CLI's own context.

- When the CLI reports no fill for a turn, the reading keeps the last value. With no value yet, it stays near 0%.
- After OpenCode restarts, the reading starts again from the next fill the CLI reports.
- A turn that fails or is stopped is not measured. OpenCode estimates its text on top of the last reading, so a long failed turn near the cap can still trigger one local compaction.
- A `compaction.buffer` setting above 20% of the window, or a `limit.context` override for the model in your OpenCode config, can do the same.
- A reading stored before a model's window was learned is not lowered afterwards. If a model later reports a much smaller window than the others, a session that was near the cap can be compacted once when it switches to that model.

## How a turn works

The CLI runs on your computer with its own tools, system prompt and conversation. It receives the messages you submitted since the agent's last reply, in order, including text and images. Usually that is one message. Several messages queued before a turn starts are sent together. A slash command is sent as the text OpenCode expands it to.

The CLI's tool calls show as Read, Edit, Delete, Move, Search, Shell, Think, Fetch, Switch Mode and Tool rows, with the file path or command beside the label. A path inside the project is shown relative to it. OpenChamber's header above the rows counts each call as a command.

Switching from Plan to Build keeps the current conversation. The extension saves the conversation ID with the exact folder where it started. Moving the session to another folder starts a new conversation. Older extension versions saved only the ID, so the first successful resume binds it to the current folder. OpenCode's fork and revert do not rewind the CLI. After a revert that removes an Antigravity reply, and in a fork, the next message starts a new CLI conversation with the visible history that remains.

If you switch from a built-in Antigravity provider to this extension, Build can attach the last visible Plan reply as a Markdown resource when the CLI supports embedded context. The reply must belong to the same session and folder, match the saved reply and fit within 128 KiB. The extension skips account-specific plans because it cannot verify the CLI account. A plan that fails these checks is not attached as a plan. The earlier visible conversation is attached as history, as described below.

When the CLI sends a task list, the chat shows its progress. If OpenCode offers `todowrite` and your rules allow it, the list also appears in **Work Status → Tasks**. Otherwise the chat shows the list as text.

OpenCode builds that support native tool settlement and withdrawal can give Antigravity access to OpenChamber tools. OpenCode checks permissions for each call. A page can accept your answer later. Automatic delivery requires a matching OpenChamber server on loopback that can verify your submission. If delivery fails, send your answer in chat.

When you switch to another provider, the extension converts Antigravity's tool calls to text with the tool name, input and result. It also recognizes older calls named `shell` or `read` when the reply identifies Antigravity or the extension can match it to saved session context. OpenCode's own tool calls keep their original results.

**Switching back shares visible conversation text with Antigravity.** For example, if you switch from Neon to Opus and back, the extension attaches your intervening messages and Opus's replies to your next Neon message. It sends them as a separate history file through ACP. When it starts a new CLI conversation in a session that already has messages, it attaches the earlier visible conversation, including earlier Antigravity turns and a compaction summary. Avoid switching if that text contains confidential information. Checks for common credential formats cannot catch every secret.

The file excludes private reasoning, system messages, attachment bodies, page submissions and tool arguments. The extension checks tool output against the saved result and shares only a few recognized shell results: a UUID from `uuidgen`, a timestamp from `date +%s`, or a processor count from `nproc` or `getconf _NPROCESSORS_ONLN`. File contents and arbitrary command output stay out of the file unless someone quotes them in visible chat text.

The history file holds at most 128 KiB and no more than the estimated remaining context budget. A longer conversation keeps its newest messages. A message that looks like it contains a credential, or that the extension cannot match to what OpenCode sent, is left out.

If the extension cannot verify what the CLI has already seen, it opens a new CLI conversation and attaches the visible history. This happens after a revert, a compaction, a turn that failed before the CLI answered, or an upgrade from a version without checkpoints. After a compaction it sends the summary and the messages that follow. The recent messages OpenCode keeps beside a summary are left out, because OpenCode stores them together with tool arguments and output. If you stop a turn the CLI had started to answer, your next message continues the same CLI conversation while that CLI process is still running. After a restart it starts a new one with the visible history.

When part of the conversation is left out, the reply starts with a note that says so. A CLI without embedded context gets no history file, and the reply says that too.

The extension sends tool results back to the call that requested them. It never resends earlier instructions, compaction summaries or system updates as your next message. A message sent during a turn goes out with the next request.

The plugin notes each message when you submit it and clears the note just before handing the message to the CLI. Only messages with a note can become new user requests. If the note cannot be cleared, the message is not sent and the turn fails with "Antigravity could not record this message, so it was not sent. It goes out with your next message." If a turn fails before a message reaches the CLI, for example because the CLI was not found, that message is sent with your next message. The plugin keeps at most 50 pending messages per session.

Session titles and compaction summaries are made locally without a model. The first message after a compaction starts a new CLI conversation from the summary. If the extension cannot read the session, or part of it is only available to another provider, the compaction fails with a message and the conversation stays as it was. A failed turn is not retried because a retry would run the agent's tools twice.

## Long-running tools

The extension adds a **Long-running tools** section to the Work Status panel. It lists the project's sessions whose turn has stayed on the same tool for at least a minute, with the tool, its file when it has one, and how long. Select a row to open the session; its own Stop button ends the turn.

- The time counts from when the section first saw the tool, so it reads `4 min+`: the tool may have started earlier. Collapsing the section restarts the count.
- The tool is the turn's newest one, as OpenChamber reports it. When the agent thinks for a long time after a tool finished, that tool still shows.
- A session waiting for your answer to a permission request or a question is not listed, because OpenChamber already asks you about it.
- A subagent's session is listed with a **Subagent** badge. Its parent, whose tool is the subagent, is then left out, so one wait shows once. With subagents inside subagents, only the deepest one that's still waiting shows.
- At most 8 sessions show, longest first. A line under them counts the rest.
- A command's text never shows, only the tool's name, because OpenChamber does not pass it to extensions.

It is most useful with the CLI's own commands: the CLI runs them inside its turn, so OpenChamber lists no background task for them, and the session only reads as running.

## With OpenCode's built-in Antigravity provider

Some OpenCode builds bring their own Google Antigravity provider (opencode#68406, behind the `antigravity` flag). With one of those, the extension can stay enabled: it offers no provider of its own, so OpenCode's runs every Antigravity turn, and the extension keeps the logo and the Long-running tools section. In an OpenCode 2.5.0 build of that branch, OpenCode's model list held only the built-in provider's models, and the extension added no provider, account or CLI process.

Pages Antigravity shows through the built-in provider do not wait for an answer. You can answer whenever you like, and Antigravity gets your answer as a message. If Antigravity first tries to show a waiting page, the extension turns it down and Antigravity asks again with a page you can answer later.

## Permissions

On builds with the native tool bridge, the extension selects the CLI's Plan mode for Plan and read-only agents and its default mode for Build when those modes are available. The plugin checks requests against the current agent's permission rules. A rule that asks opens a prompt, and "Always" saves a rule in OpenChamber for the project.

- A file outside the session's folder and the project first asks for access to its folder (`external_directory`, shown as "Access files outside the project"). "Always" allows that folder, or the whole repository it is in.
- Then a read asks `read`, and an edit asks `edit`. "Always" allows every read, or every edit, as it does in OpenCode.
- OpenCode's own command scanner splits a command into its parts. One `shell` prompt lists them, each part is checked against your rules on its own, and "Always" saves each part's prefix, such as `git status *`. A `cd` into a folder outside the project first asks for access to that folder. As in OpenCode, paths among a command's arguments are not checked, so `ls ../other` asks only `shell`.
- A command the scanner cannot read, such as one with an unclosed quote, asks for access to every folder, after any outside folder the request names, and then `shell` for the whole command, without "Always". If your rules deny any shell command, it is refused without asking.
- In our runs the CLI searched, listed and fetched with commands, which are checked as commands. A search or fetch request of its own is refused, because the plugin cannot see its search term or URL.
- Anything else asks `antigravity`.

Where the plugin differs from OpenCode:

- A path the CLI reports in resolved form, such as `/private/var/...` for a project under `/var/...`, still counts as inside, unless part of it is a dangling symlink.
- Paths a command request lists as its locations are checked like files. OpenCode checks only a command's working directory and `cd` targets, and the CLI has listed none in our runs.
- The refusal of a command the scanner cannot read looks only at the agent's and the session's rules, so it can refuse where OpenCode would ask.
- Search and fetch requests of the CLI's own are refused, and so is any request whose locations or path name a URL (`scheme://...`).
- An edit prompt names the file but does not preview the change.

Declining without feedback ends the turn. Feedback you type when rejecting goes to the CLI word for word as your next message in the same turn, and the CLI answers it. OpenChamber's prompt has no feedback field yet; OpenCode's terminal interface has one. The reason a deny rule gives is not sent.

A request without an "allow once" choice is refused without asking you. A turn without an identifiable agent is refused. When the plugin refuses a command, search, fetch or URL target on its own, OpenCode's log says why.

When you stop a turn while a permission request is open, the plugin tries to close that request by answering it "once". The answer allows nothing: the turn is already stopped and the CLI was already told the request was cancelled. The session's next turn waits up to three seconds for that cleanup.

The extension never selects "always allow" inside the CLI. The CLI's own settings decide what it does without asking, including reading and searching inside its project.

## The CLI's environment and path

The CLI receives the OpenCode server's environment without variables whose names start with `OPENCODE_` or `OPENCHAMBER_`.

Set `OPENCODE_ANTIGRAVITY_PATH` on the OpenCode server to the CLI's full path. When set, no other location is tried. Otherwise the extension searches `PATH`, then `~/.local/bin`, `/opt/homebrew/bin` and `/usr/local/bin` on non-Windows systems. `PATH` entries must be full paths; relative entries are ignored. On Windows a path needs a drive letter or must be a UNC path.

## Troubleshooting

- **Google Antigravity is missing from the model picker.** If the CLI is not found and no model list was saved earlier, the provider is not offered and nothing is logged: install the CLI and restart OpenChamber. Otherwise run `agy` in a terminal, fix what it reports, then restart OpenChamber. If you disabled it in **Settings → Providers**, choose **Enable** next to it under **Disabled providers**.
- **The Google Antigravity card shows no models.** The reason is in the OpenCode log. Run `agy` in a terminal, fix what it reports, then restart OpenChamber.
- **"Antigravity CLI (agy) not found. Install it and restart OpenChamber. If agy is installed elsewhere, set OPENCODE_ANTIGRAVITY_PATH to its full path."** Install the CLI or set the override to its full path.
- **"The Antigravity CLI exited before it answered. Run agy in a terminal to see why."** Run `agy` and resolve the error it reports.
- **"Antigravity is not signed in. Run agy in a terminal and sign in."** Run `agy` and complete sign-in.
- **"The Antigravity CLI did not answer. Run agy in a terminal to check it."** Run `agy` and check the CLI.
- **"Antigravity returned an error. Run agy in a terminal to check the CLI and your account."** Run `agy` and check the CLI and account.
- **The reply says the service has been disabled for the account.** This message comes from Google. See Terms and risk and appeal with Google.
- **"Antigravity models only answer chat messages. Pick a different Small Model in Settings → Sessions."** Choose another Small Model in that setting.

If a control request to the CLI gets no answer within 30 seconds, the plugin stops that CLI process. The next message starts it again and tries to resume the conversation if the CLI supports it.

## Remove

Remove the extension in **Settings → Extensions**. Its card in **Settings → Providers** goes with it. The CLI stays installed and signed in.

