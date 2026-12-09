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

## Provider connection

- The plugin registers an OpenCode integration under the provider's id with one `external` method and creates the connection itself (`provider-connection.ts`). That gives the Providers card its status. Without an integration OpenChamber shows no badge, an API key form that cannot work, and no models.
- The provider is offered with `activation: "enabled"`, so OpenCode lists it and its models with or without a connection, and the Providers card reads **Not signed in** without one. With `auto`, an integration without a connection hides the provider and its models. The user's Disable still hides an `enabled` provider.
- No error withdraws the integration: without it the card loses its status and offers an API key form that cannot work. A failed connect stops auto-connect for that plugin instance, and the user can still connect from the card. The transform registers nothing only while the plugin does not own the provider.
- Evidence of sign-in is a non-empty model list, never the CLI's presence.
- Connecting is serialized by a mutex on `globalThis`. OpenCode runs one plugin instance per project location in one process, a second `connect.external` creates a second account ("Accounts: 2"), plugin storage cannot elect a single writer, and the plugin API cannot delete a credential.
- Storage key `providerConnected` is `"pending"` from just before the plugin connects and `true` once a connection is created or observed. No connection with `true` stored means the user removed the account, and the plugin does not connect again, including after a restart. `"pending"` with no connection means an attempt did not finish, and the plugin connects.
- The stored credential is `{ type: "external", methodID }`, with no secret. The terms boundary above is unchanged.
- `needs_auth` does not survive an OpenCode restart, and OpenChamber 2.8.2 does not refresh an open Providers view on a status-only change.
- A `connect.external` call that does not settle within its deadline stops auto-connect in every plugin instance for the life of the process, because a late commit could otherwise become a second account. A slow read only ends that attempt.
- OpenChamber shows no card for a provider with no models and no account, so there is no card before the CLI has listed its models once. Do not offer a placeholder model to force one.
- Each plugin instance clears the `needs_auth` it reported. Evidence of sign-in in one instance asks every live instance to clear its own.
- A rejected `needs_auth` clear is retried a few times with growing delays, and a newer sign-in failure cancels the retry.
- One limit is accepted. Writing `true` is retried, but if every write fails, the user removes the account and OpenCode restarts, the plugin connects once more.

## Manifest

- `contributes.panel` carries only the extension's identity (id, name, icon). The plugin has no page and no service process.
- `engines.openchamber` is `>=2.8.1`. The host test covers 2.8.2.

## Unverified against the real CLI

No turn has run against a working Antigravity account. The stand-in encodes these as assumptions; delete a line when a real run confirms it.

- the tool kinds and argument shapes the CLI sends;
- the shape of its permission requests, and what cancel does while one is open;
- whether `usage_update` arrives on every turn;
- anything on Windows.
- the provider connection in an OpenCode that OpenChamber did not start, and in a remote workspace.
