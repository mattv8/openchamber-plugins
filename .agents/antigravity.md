# Google Antigravity domain constraints

User-visible behavior is described in [`plugins/antigravity/README.md`](../plugins/antigravity/README.md). This file holds the rules behind it and the reasons, so a later change does not undo them.

## Terms boundary

Section 6 of Antigravity's terms permits running the unmodified CLI through its supported interfaces behind a third-party UI. Everything here keeps the plugin inside that.

- The plugin starts one program, `agy acp`, without a shell. It reads no CLI credentials or config and calls no Google API.
- Only messages the user submitted reach the CLI. Titles and compaction summaries are answered locally without a model (`side-requests.ts`), because answering them through the CLI would make it a raw model proxy.
- Subagent results, shell output, system updates and compaction summaries stay in OpenCode.
- OpenChamber's agent tools are not offered to the CLI. The maintainer declined an MCP bridge for them, and the README says the tools are unavailable during an Antigravity turn.
- The child process gets the server's environment without variables whose names start with `OPENCODE_` or `OPENCHAMBER_` (`acp/child-env.ts`).

## Turns

- A message is handed to the CLI at most once. Its id enters a per-session outbox in plugin storage when the user submits it and leaves just before the prompt is sent (`user-input.ts`, `recordHandover` in `setup.ts`). A message without an outbox entry is never sent, and a failed outbox write fails the turn.
- A failed turn is not retried, because a retry would run the agent's tools twice.
- Fork, revert and compaction change OpenCode's history only. The CLI keeps its own conversation.

## Permissions

- The plugin never sets the CLI's mode, so the CLI keeps its default, which asks before edits and commands. Each request is checked against the current agent's OpenCode permission rules (`permission-bridge.ts`).
- The plugin never answers `allow_always`. "Always" saves a rule in OpenChamber for the project.
- A request without an allow-once option is refused without a prompt. A turn without an identifiable agent is refused.

## Context window

- Each model declares the window the CLI reports, saved under the storage key `contextWindows`. Before a model's first turn it declares 1,000,000 tokens.
- The reported fill stops at `fillLimit` of the smallest window any offered model declares: `floor(window * 0.8) - 60000` (`context-window.ts`). Above that OpenCode compacts, and compaction cannot shrink the CLI's own context.
- Every turn that finishes without an error reports at least 1 input token, so OpenCode treats the turn as measured. A turn without a reading from the CLI carries the last one.

## Tool rows

- Tool names are fixed: `antigravity_` plus one of ten kinds (`tool-name.ts`). An unknown kind becomes `antigravity_other`. The input is `{ summary, tool, arguments }`.
- `contributes.tools` in `package.json` has one rule per name, with its label, icon and subtitle. A new kind changes both files.
- Paths inside the project are shown relative to it.
- The "Ran N commands" header above the rows belongs to OpenChamber. An extension cannot change it.

## Manifest

- `contributes.panel` carries only the extension's identity (id, name, icon). The plugin has no page, no Settings card and no service process.
- `engines.openchamber` is `>=2.8.1`. The host test covers 2.8.2.

## Unverified against the real CLI

No turn has run against a working Antigravity account. The stand-in encodes these as assumptions; delete a line when a real run confirms it.

- the tool kinds and argument shapes the CLI sends;
- the shape of its permission requests, and what cancel does while one is open;
- whether `usage_update` arrives on every turn;
- anything on Windows.
