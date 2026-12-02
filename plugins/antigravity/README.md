# Google Antigravity provider

Google Antigravity models appear in OpenChamber's model picker. Each turn runs through the Antigravity CLI on your computer.

## Terms and risk

Section 6 of [Antigravity's terms](https://antigravity.google/terms) permits running the unmodified CLI through supported interfaces, such as the Agent Client Protocol behind a third-party UI. This extension runs only `agy acp`, never reads the CLI's credentials and never calls Google's APIs itself.

Google decides how it enforces its terms. At least one user reported a suspension for an ACP wrapper after the terms changed. Use this extension at your own risk.

Antigravity and its mark are Google's. This extension is not affiliated with or endorsed by Google.

## Status

The extension has been tested against a scripted stand-in for the CLI inside OpenCode 2.4.3. Those tests cover streaming, tool rows, permission prompts, interrupt, restart and resume. With the same stand-in, it installs from the ZIP into OpenChamber 2.8.2, where its models, tool rows and permission prompts appear. The real CLI has only run in a protocol check, where it listed its models. No turn has run against a working Antigravity account yet, and it has not been run on Windows.

## Requirements

- OpenChamber 2.8.1 or later. The plugin has been tested with OpenCode 2.4.3.
- The Antigravity CLI installed and signed in.
- OpenChamber starts OpenCode itself, which is the default. If OpenChamber connects to an OpenCode it did not start, the extension's entry in **Settings → Extensions** offers **Add to global config**. This loads the plugin into that OpenCode when it runs on the same machine.

## Install

From the repository root, build and package the extension:

```sh
bun run build -- antigravity
bun run package -- antigravity
```

In **Settings → Extensions → Add extension**, drop `artifacts/antigravity/antigravity.zip` on the **Folder, ZIP, or URL** field or pick it with the archive button next to it. You can also paste the full path of that ZIP or of the packaged folder at `artifacts/antigravity/package`. Choose **Allow and enable** to let it add a plugin to OpenCode.

Enterprise mode refuses ZIP installs. Installing a local folder requires `allowLocalExtensions` in the enterprise policy file. Git installation is not available yet.

## First run

1. [Install the Antigravity CLI](https://antigravity.google/docs/getting-started/).
2. Run `agy` in a terminal and sign in.
3. Restart OpenChamber.
4. Open a new session and choose a Google Antigravity model.

## Choose a model and effort

Models come from your account. Effort levels are variants ordered from minimal to max. If you choose no level, a turn uses High when the model offers it. Models with one level show it in the name.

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

Earlier messages from before you switched to Antigravity do not reach the CLI. The chat says so once. OpenCode's fork and revert do not reach it. A message sent during a turn does not change that turn; it is delivered with the next request. OpenChamber's own agent tools are unavailable during an Antigravity turn.

Text you did not submit, including subagent results, shell output, compaction summaries and system updates, never reaches the CLI. When a turn starts with nothing new from you, the reply says so and nothing is sent.

The plugin notes each message when you submit it and clears the note just before handing the message to the CLI. A message without a note is never sent, so a message is handed over at most once, and a forked session does not resend its parent's messages. If the note cannot be cleared, the message is not sent and the turn fails with "Antigravity could not record this message, so it was not sent. It goes out with your next message." If a turn fails before a message reaches the CLI, for example because the CLI was not found, that message is sent with your next message. The plugin keeps at most 50 submitted messages per session that have not been sent, and messages you sent while another model was answering are not sent to the CLI when you switch to an Antigravity model.

Session titles and compaction summaries are made locally without a model. Compacting does not shrink the CLI's own context. A failed turn is not retried because a retry would run the agent's tools twice.

## Permissions

The CLI stays in its default mode, which asks before edits and commands. Each request is checked against the current agent's OpenChamber permission rules: `edit`, `shell`, `read`, `grep`, `webfetch`, or `antigravity` for anything else. A rule that asks opens a prompt. Declining without feedback ends the turn. Rejecting with feedback tells the agent no, and the agent continues. "Always" saves the rule in OpenChamber for the project.

A request without an "allow once" choice is refused without asking you. A turn without an identifiable agent is refused.

When you stop a turn while a permission request is open, the plugin tries to close that request by answering it "once". The answer allows nothing: the turn is already stopped and the CLI was already told the request was cancelled. The session's next turn waits up to three seconds for that cleanup.

The extension never selects "always allow" inside the CLI. The CLI's own settings decide what it does without asking, including reading and searching.

## The CLI's environment and path

The CLI receives the OpenCode server's environment without variables whose names start with `OPENCODE_` or `OPENCHAMBER_`.

Set `OPENCODE_ANTIGRAVITY_PATH` on the OpenCode server to the CLI's full path. When set, no other location is tried. Otherwise the extension searches `PATH`, then `~/.local/bin`, `/opt/homebrew/bin` and `/usr/local/bin` on non-Windows systems. `PATH` entries must be full paths; relative entries are ignored. On Windows a path needs a drive letter or must be a UNC path.

## Troubleshooting

- **Google Antigravity is missing or shows no models.** If the CLI is not found and no model list was saved earlier, the provider is not listed and nothing is logged. Install the CLI and restart OpenChamber. If the provider is listed without models, the reason is in the OpenCode log. Run `agy` in a terminal, fix what it reports, then restart OpenChamber.
- **"Antigravity CLI (agy) not found. Install it and restart OpenChamber. If agy is installed elsewhere, set OPENCODE_ANTIGRAVITY_PATH to its full path."** Install the CLI or set the override to its full path.
- **"The Antigravity CLI exited before it answered. Run agy in a terminal to see why."** Run `agy` and resolve the error it reports.
- **"Antigravity is not signed in. Run agy in a terminal and sign in."** Run `agy` and complete sign-in.
- **"The Antigravity CLI did not answer. Run agy in a terminal to check it."** Run `agy` and check the CLI.
- **"Antigravity returned an error. Run agy in a terminal to check the CLI and your account."** Run `agy` and check the CLI and account.
- **The reply says the service has been disabled for the account.** This message comes from Google. See Terms and risk and appeal with Google.
- **"Antigravity models only answer chat messages. Pick a different Small Model in Settings → Sessions."** Choose another Small Model in that setting.

If a control request to the CLI gets no answer within 30 seconds, the plugin stops that CLI process. The next message starts it again and resumes the conversation.

## Remove

Remove the extension in **Settings → Extensions**. The CLI stays installed and signed in.

## Development

From the repository root, run `bun run build -- antigravity`, `bun run package -- antigravity`, and `bun test tooling`.
