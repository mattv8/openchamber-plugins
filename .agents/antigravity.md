# Google Antigravity domain constraints

User-visible behavior is described in [`plugins/antigravity/README.md`](../plugins/antigravity/README.md). This file holds the rules behind it and the reasons, so a later change does not undo them.

## Terms boundary

Section 6 of Antigravity's terms permits running the unmodified CLI through its supported interfaces behind a third-party UI. Everything here keeps the plugin inside that.

- The plugin starts one program, `agy acp`, without a shell. It reads no CLI credentials or config and calls no Google API.
- User prompts come from submitted messages and verified page answers. Titles and compaction summaries are answered locally without a model (`side-requests.ts`).
- On the first Build prompt after a built-in provider's Plan turn, attach only the last visible plan as an ACP resource when `embeddedContext` is advertised. Require matching stored and request text, session, cursor and exact directory. Do not resume an ID taken from the transcript or turn history into prompt text.
- Feedback the user types when rejecting a permission request is the one other text that reaches the CLI: word for word, as the next prompt of the same turn (`acp/session.ts`). Its only source is `Permission.CorrectedError` behind `Tool.Error`; a deny rule's reason (`Permission.BlockedError`) is not user text and is never sent.
- Return native tool results only to the authenticated MCP request that initiated them. Never turn results, system updates or compaction summaries into user prompts.
- The plugin provider may offer a per-session loopback MCP bridge when the primary OpenCode stream supports native settlement and withdrawal. Expose only advertised tools. Let OpenCode execute and check permissions, withdraw abandoned requests before agy's deadline, and refuse ambiguous dispatch. Older hosts get no bridge. The built-in provider owns its own bridge.
- The child process gets the server's environment without variables whose names start with `OPENCODE_` or `OPENCHAMBER_` (`acp/child-env.ts`).

## Turns

- A message is handed to the CLI at most once. Its id enters a per-session outbox in plugin storage when the user submits it and leaves just before the prompt is sent (`user-input.ts`, `recordHandover` in `setup.ts`). A message without an outbox entry is never sent, and a failed outbox write fails the turn.
- A failed turn is not retried, because a retry would run the agent's tools twice.
- Fork, revert and compaction change OpenCode's history only. The CLI keeps its own conversation.
- Bind saved ACP IDs to the exact working directory. A successful legacy resume establishes the first binding. Invalidate earlier bindings on observed account removal or authentication failure. These signals cannot establish the CLI account's identity.
- ACP plan notifications replace the whole list. Use a provider-executed `todowrite` only when offered and allowed; otherwise show the snapshot as text. Keep ordinary native tool results intact on provider handoff.

## Permissions

- Select only advertised Plan and default modes. Preserve edit and command checks against the current agent's OpenCode permission rules (`permission-bridge.ts`) in either mode. Stop before prompting if the CLI cannot confirm a requested change.
- The plugin never answers `allow_always`. "Always" saves a rule in OpenChamber for the project.
- A request without an allow-once option is refused without a prompt. A turn without an identifiable agent is refused.
- Each request makes the assertions OpenCode 2.4.5 makes for its own tools, in OpenCode's order (`acp/permission.ts`): `external_directory` for targets outside `location.directory` and `location.project.directory`, then the tool's own action with OpenCode's resource and `save` (`*` for reads and edits, the scanner's prefix per command). These were captured from a running OpenCode, not inferred. The first assertion that is not allowed ends the sequence.
- The ports keep OpenCode's control flow so a newer version diffs cleanly: `permission/file-access.ts` (`src/file-access.ts`), `permission/shell-scan.ts` (`src/shell/parse.ts`, around `@opencode/core/shell/scan`, which the bundle includes as is) and `permission/policy.ts` (`hasDeny`). `tests/permission/shell-scan.test.ts` runs the real wrapper from the pinned `@opencode/core` against the port.
- Targets are `toolCall.locations` together with agy's `Path`. A command runs in the session's folder, because agy sends no working directory; its `locations`, if a CLI sends any, join the external check, which is stricter than OpenCode.
- The one place the plugin is looser than OpenCode: a path that is outside lexically but inside after resolving symlinks counts as inside, because a CLI may report resolved paths (`/private/var` for a `/var` project). It applies only when every unresolved part of the path does not exist; a dangling symlink keeps the path outside.
- A command the scanner cannot read keeps OpenCode's fallback: one `external_directory` request for any known outside folder (working directory, `locations`) followed by `*`, then `shell` on the whole command, neither with `save`. It is refused when the agent's rules followed by the session's can reach a `shell` deny, as OpenCode's `UnverifiableError` does. Session overrides kept elsewhere are not read, so the plugin can refuse where OpenCode would ask; a failed read of the rules refuses.
- `search` and `fetch` requests are always refused. The plugin cannot see their search term or URL, and checking a title instead lets a scoped `ask` or `deny` rule slip, so they wait until a real CLI sends them and their fields are known.
- Requests of kinds the plugin does not map (`think`, `switch_mode`, `other`) ask the `antigravity` rule, which OpenCode's build agent allows by default. The maintainer chose this over refusing them until they are mapped: the user decides through that rule, and a new CLI tool keeps working. Their paths still get the external check, and a URL target is still refused.
- A request whose `locations` or `Path` names a URL is refused before planning. ACP defines locations as file paths, and resolving a URL as one would count it as inside the project and skip every check but `antigravity`.
- What the plugin refuses on its own (a command the scanner cannot read under a shell deny, any search or fetch, a URL target) and planning errors are logged with a fixed message and no paths, commands or rules. A request refused for lacking an allow-once option is not logged, and neither is a denial by a rule or by the user, which OpenChamber shows.
- Paths among a command's arguments are not checked, as in OpenCode. Asking for them would prompt on every `ls ../x` that OpenCode lets through.
- An edit prompt carries no `metadata.files`, so OpenChamber shows no preview of the change. The CLI's request carries a diff that could become one.

## Context window

- Each model declares the window the CLI reports, saved under the storage key `contextWindows`. Before a model's first turn it declares 1,000,000 tokens.
- The reported fill stops at `fillLimit` of the smallest window any offered model declares: `floor(window * 0.8) - 60000` (`context-window.ts`). Above that OpenCode compacts, and compaction cannot shrink the CLI's own context.
- Every turn that finishes without an error reports at least 1 input token, so OpenCode treats the turn as measured. A turn without a reading from the CLI carries the last one.

## Tool rows

- Tool names are fixed: `antigravity_` plus one of ten kinds (`tool-name.ts`). An unknown kind becomes `antigravity_other`. The input is `{ summary, tool, arguments }`.
- `contributes.tools` in `package.json` has one rule per name, with its label, icon and subtitle. A new kind changes both files.
- Paths inside the project are shown relative to it.
- The "Ran N commands" header above the rows belongs to OpenChamber. An extension cannot change it.

## Pages through the built-in provider

- agy 1.5.27 ended an MCP tool call after 3 minutes with `MCP tool call to server "opencode-…" timed out after 3m0s: context deadline exceeded`, so bridged pages cannot wait for an answer. The plugin refuses a bridged `awaitAnswer` call and tells agy to call again with `answerLater`.
- Do not rewrite the call's arguments. OpenChamber draws the page from agy's own arguments, so a rewritten call would not become an answer-later page. The refusal returns `ok: false`, which draws no page.
- The page and its answer line up when the built-in provider pairs the bridged call with agy's tool entry. An unpaired call runs as `acp_bridge_<uuid>`, which has no transcript entry, so its page is not drawn. The second call carries `answerLater` in the paired entry.
- The wrapper rethrows the signal's abort reason when a passed-through call rejects after a stop. Otherwise OpenCode's promise adapter can replace the tool's abort error with an interruption error.

## Switching to another provider

- OpenCode replays each `antigravity_*` call and its result to the next provider as a tool that provider ran itself (`to-llm-message.ts`). Anthropic Messages rejects a server tool it does not know, Gemini and OpenAI Chat reject a tool result in an assistant message, and OpenAI Responses turns it into a user message.
- So unscoped `context`, `compaction`, `generate` and `title` hooks replace each call and its result with one text part, `Antigravity tool <name> (<input>) result:` or `failed:`, in every request to another provider (`handoff.ts`). Requests to `antigravity` keep the parts.
- A call without a result is dropped, and so is an assistant message left empty.
- The hooks run on every request of every provider, so they never throw and return the same list when there is nothing to rewrite.
- opencode#68406 does the same in core for its ACP backend. Once OpenCode lowers another provider's hosted tools itself, these hooks can go.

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
- OpenCode's built-in Antigravity provider (opencode#68406, flag `antigravity`) registers `antigravity` with an empty package before plugin transforms run, so `offerProvider` registers nothing and every `owned`-gated hook stays off. The extension stays enabled next to it for the logo and the Long-running tools section. Checked in an isolated OpenCode 2.5.0 build of that branch with the plugin loaded from `dist/plugin`: the provider list held only the built-in provider and its models, the plugin was active, and it registered no provider, integration or CLI process. Keep the `editor.get` check first in `offerProvider`, because that check is what makes this work.

## Manifest

- `contributes.panel` carries only the extension's identity (id, name, icon); `panel.icon` is also the Work Status section's header icon. The plugin has no page and no service process.
- `contributes.statusSection` is the Long-running tools frame (`dist/status/long-running.html`, built from `src/status/`), and `contributes.capabilities` declares `sessions`, which the frame needs to read session records and open a session.
- Every new capability costs an approval on update, and until the user gives it the extension is inactive: OpenChamber loads a guest's OpenCode plugin only when all its requested capabilities are granted (`isActive` in OpenChamber's `packages/web/server/lib/guests/agent-context.ts`). On an OpenCode without the built-in provider, the Antigravity models are gone until the user approves. The update opens the approval dialog itself. Add a capability only for a feature that needs it.
- No Stop control: stopping a turn needs `contributes.service` plus `sessionControl`, and the plugin keeps no service process. A row opens the session, whose own Stop ends the turn.
- `engines.openchamber` is `>=2.8.2`: the section's APIs (`onDirectory`, `onProjects`, `onSessions`, `openSession`, `setHeight`) were checked in SDK 2.8.2, and the host test runs 2.8.2.

## Long-running tools

- A session counts while `activity` is `running` and the same `{name, target}` has been its `tool` for 60 s (`src/status/long-running.ts`). Waiting for a permission or a question, retrying, idle and archived sessions don't, because OpenChamber already prompts for the first two.
- SDK 2.8.2 has no tool start time and no finished flag: `tool` is the newest unfinished call, else the last one that ended in the turn. So time counts from when the frame first saw the tool (`4 min+`), collapsing the section restarts it, and a long think after a tool shows under that tool. The target is the host's own short form (relative to the session directory, else the file name); the frame shows it as given and never sees a command's text.
- A child session (`parentId`) shows with a `Subagent` badge. A session whose tool is the subagent call (`subagent` in OpenCode 2, `task` in OpenCode 1 and migrated sessions) is hidden while any session below it is long-running, walking `parentId` through the whole snapshot. In a chain of subagent waits only the deepest long-running session shows, so one wait appears once; a parent running any other tool stays listed next to its child.
- Rows label OpenCode's built-in tools the way OpenChamber's tool rows do (`toolHelpers.ts` in OpenChamber), and the ten `antigravity_*` tools with their rule's `name` in the manifest, which a test keeps in step. Any other tool shows its raw name.
- At most 8 rows, longest first, then a line counting the rest. The frame checks every 5 s and repaints only when the visible rows change, so a screen reader doesn't hear the list rebuilt every tick.

## What the real CLI sends

Seen in the recorded runs of agy 1.5 with a signed-in account, in OpenChamber 2.9.0 with OpenCode 2.4.5; other versions or prompts may send more. The stand-in (`tests/fixtures/fake-agent.ts`) copies the read and command shapes.

- `read_file` (kind `read`): `Path`, sometimes `StartLine` and `EndLine`. `edit_file` (kind `edit`): `Path`, `Target`, `Replacement`. `write_file` (kind `edit`): `Path`, `Content`, `Append`. Each carries the absolute path in `Path` and in `locations`, and an edit's permission request can carry a diff.
- `run_command` (kind `execute`): `CommandLine`, `WaitMsBeforeAsync`, `toolSummary`, with no `locations` and no working directory; it runs in the ACP session's `cwd`. The title is the command.
- It searches, lists, finds and fetches through `run_command` (`rg`, `ls`, `find`, `curl`). No `search` or `fetch` kind has been seen.
- It asks before reads only outside its project. Permission options are `allow_once` and `reject_once`. After `reject_once` it ends the turn without text.
- `usage_update` arrives on every turn.

## Unverified against the real CLI

Delete a line when a real run confirms it.

- what cancel does while a permission request is open;
- anything on Windows;
- the provider connection in an OpenCode that OpenChamber did not start, and in a remote workspace.
