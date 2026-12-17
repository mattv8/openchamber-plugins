import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startAgent } from "../../src/plugin/acp/client.js";
import { TERMINATION_GRACE_MS } from "../../src/plugin/acp/process-tree.js";
import type { AgentUpdate } from "../../src/plugin/types.js";

const binary = fileURLToPath(new URL("../fixtures/fake-agent.ts", import.meta.url));

test("streams a turn through an ACP child", async () => {
  const dir = await mkdtemp(join(tmpdir(), "fake-agy-"));
  const log = join(dir, "log");
  const agent = await startAgent({ binary, cwd: dir, env: { ...process.env, FAKE_AGY_LOG: log, OPENCODE_SECRET: "secret", OPENCHAMBER_TOKEN: "secret" }, clientVersion: "test", permission: async () => ({ outcome: { outcome: "cancelled" } }) });
  try {
    expect(agent.supportsResume).toBe(true);
    const session = await agent.newSession(dir, { type: "http", name: "unavailable", url: "http://127.0.0.1:1/mcp", headers: [] });
    expect(session.models[0]).toEqual({ slug: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" });
    await agent.setModel(session.sessionId, "gemini-4-neon-low");
    const updates: AgentUpdate[] = [];
    const result = await agent.prompt({ sessionId: session.sessionId, parts: [{ kind: "text", text: "[tool]" }], onUpdate: (update) => updates.push(update), signal: new AbortController().signal });
    expect(updates.filter((update) => update.kind === "tool-call" || update.kind === "tool-call-update")).toHaveLength(3);
    expect(updates.filter((update) => update.kind === "tool-call-update")[0]).toEqual({ kind: "tool-call-update", call: { toolCallId: "call-1", status: "in_progress", rawInput: { path: "/repo/a" } } });
    expect(updates.some((update) => update.kind === "thought")).toBe(true);
    expect(result.contextTokens).toBe(1234);
    expect(result.contextWindow).toBe(1_000_000);
    expect(result.usage).toEqual({ output: 5, thought: 2 });
    const records = (await readFile(log, "utf8")).trim().split("\n").map((line: string) => JSON.parse(line));
    expect(records.find((record: { method: string }) => record.method === "session/new").params.mcpServers).toEqual([]);
    expect(records.some((record: { method: string }) => record.method === "session/set_model")).toBe(true);
    expect(records.find((record: { method: string }) => record.method === "initialize").params.clientInfo).toEqual({ name: "openchamber-antigravity", version: "test" });
    const capabilities = records.find((record: { method: string }) => record.method === "initialize").params.clientCapabilities;
    expect(capabilities.fs).toEqual({ readTextFile: false, writeTextFile: false });
    expect(capabilities.terminal).toBe(false);
    expect(records[0].params.argv).toEqual(["acp"]);
    expect(records[0].params.envNames.filter((name: string) => /^(OPENCODE_|OPENCHAMBER_)/i.test(name))).toEqual([]);
  } finally {
    await agent.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("preserves the captured MCP permission request over ACP", async () => {
  const requests: unknown[] = [];
  const warnings: string[] = [];
  const agent = await startAgent({ binary, cwd: tmpdir(), env: process.env, clientVersion: "test", warn: (message) => { warnings.push(message); }, permission: async (request) => {
    requests.push(request);
    return { outcome: { outcome: "cancelled" } };
  } });
  try {
    const session = await agent.newSession(tmpdir());
    await agent.prompt({ sessionId: session.sessionId, parts: [{ kind: "text", text: "[permission-mcp]" }], signal: new AbortController().signal, onUpdate: () => {} });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      sessionId: session.sessionId,
      toolCall: {
        name: "call_mcp_tool",
        rawInput: { Arguments: {}, ServerName: "opencode", ToolName: "demo_marker" },
      },
    });
    await agent.prompt({ sessionId: session.sessionId, parts: [{ kind: "text", text: "[permission-mcp] [conflict]" }], signal: new AbortController().signal, onUpdate: () => {} });
    expect(requests).toHaveLength(1);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).not.toMatch(/unexpected|demo_marker|opencode/i);
  } finally { await agent.close(); }
});

test("advertises HTTP support without close or resume capabilities", async () => {
  const agent = await startAgent({ binary, cwd: tmpdir(), env: { ...process.env, FAKE_AGY_MODE: "http-only" }, clientVersion: "test", permission: cancelledPermission });
  try {
    expect(agent).toMatchObject({ supportsHttp: true, supportsResume: false, canRebind: false });
  } finally { await agent.close(); }
});

test.each([
  ["embedded-http", true],
  ["embedded-context", false],
  ["http-only", false],
  ["default", false],
])("sends the tool directory only with both capabilities: %s", async (mode, supported) => {
  const dir = await mkdtemp(join(tmpdir(), "fake-agy-"));
  const log = join(dir, "log");
  const agent = await startAgent({ binary, cwd: dir, env: { ...process.env, FAKE_AGY_LOG: log, FAKE_AGY_MODE: mode }, clientVersion: "test", permission: cancelledPermission });
  try {
    const server = { type: "http" as const, name: "fixture", url: "http://127.0.0.1:1/mcp", headers: [] };
    const session = await agent.newSession(dir, server);
    const toolDirectory = '{"tools":["example_search"]}';
    const parts = [{ kind: "text" as const, text: "  current\nunchanged  " }];
    await agent.prompt({ sessionId: session.sessionId, parts, ...{ toolDirectory }, signal: new AbortController().signal, onUpdate: () => {} });
    if (supported) {
      await agent.prompt({ sessionId: session.sessionId, parts, ...{ toolDirectory, history: "{}" }, signal: new AbortController().signal, onUpdate: () => {} });
      await agent.prompt({ sessionId: session.sessionId, parts, ...{ toolDirectory, previousPlan: "plan" }, signal: new AbortController().signal, onUpdate: () => {} });
    }
    const records = (await readFile(log, "utf8")).trim().split("\n").map((line: string) => JSON.parse(line));
    if (supported) expect(records.find((record: { method: string }) => record.method === "session/new").params.mcpServers).toEqual([server]);
    const prompts = records.filter((record: { method: string }) => record.method === "session/prompt").map((record: { params: { prompt: unknown[] } }) => record.params.prompt);
    expect(prompts).toHaveLength(supported ? 3 : 1);
    expect(prompts[0]).toEqual([
      ...(supported ? [{ type: "resource", resource: { uri: "openchamber://context/available-mcp-tools.json", mimeType: "application/json", text: toolDirectory } }] : []),
      { type: "text", text: "  current\nunchanged  " },
    ]);
    if (supported) {
      expect(prompts[1]).toEqual([{ type: "resource", resource: { uri: "openchamber://context/conversation-history.json", mimeType: "application/json", text: "{}" } }, { type: "text", text: "  current\nunchanged  " }]);
      expect(prompts[2]).toEqual([{ type: "resource", resource: { uri: "openchamber://context/previous-assistant-plan.md", mimeType: "text/markdown", text: "plan" } }, { type: "text", text: "  current\nunchanged  " }]);
    }
  } finally { await agent.close(); await rm(dir, { recursive: true, force: true }); }
});

test("sends conversation history as an embedded resource before user parts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "fake-agy-"));
  const log = join(dir, "log");
  const agent = await startAgent({ binary, cwd: dir, env: { ...process.env, FAKE_AGY_LOG: log, FAKE_AGY_MODE: "embedded-context" }, clientVersion: "test", permission: cancelledPermission });
  try {
    const session = await agent.newSession(dir);
    const history = '{"messages":[{"role":"user","text":"earlier"}]}';
    await agent.prompt({ sessionId: session.sessionId, parts: [{ kind: "text", text: "current" }, { kind: "image", data: "aGk=", mimeType: "image/png" }], ...{ history }, signal: new AbortController().signal, onUpdate: () => {} });
    const records = (await readFile(log, "utf8")).trim().split("\n").map((line: string) => JSON.parse(line));
    expect(records.find((record: { method: string }) => record.method === "session/prompt").params.prompt).toEqual([
      { type: "resource", resource: { uri: "openchamber://context/conversation-history.json", mimeType: "application/json", text: history } },
      { type: "text", text: "current" },
      { type: "image", data: "aGk=", mimeType: "image/png" },
    ]);
    await agent.prompt({ sessionId: session.sessionId, parts: [{ kind: "text", text: "next" }], previousPlan: "plan", signal: new AbortController().signal, onUpdate: () => {} });
    const updated = (await readFile(log, "utf8")).trim().split("\n").map((line: string) => JSON.parse(line));
    expect(updated.filter((record: { method: string }) => record.method === "session/prompt")[1].params.prompt).toEqual([
      { type: "resource", resource: { uri: "openchamber://context/previous-assistant-plan.md", mimeType: "text/markdown", text: "plan" } },
      { type: "text", text: "next" },
    ]);
  } finally { await agent.close(); await rm(dir, { recursive: true, force: true }); }
});

test("rejects history without embedded context before dispatch", async () => {
  const dir = await mkdtemp(join(tmpdir(), "fake-agy-"));
  const log = join(dir, "log");
  const agent = await startAgent({ binary, cwd: dir, env: { ...process.env, FAKE_AGY_LOG: log }, clientVersion: "test", permission: cancelledPermission });
  try {
    const session = await agent.newSession(dir);
    await expect(agent.prompt({ sessionId: session.sessionId, parts: [{ kind: "text", text: "current" }], ...{ history: "{}" }, signal: new AbortController().signal, onUpdate: () => {} })).rejects.toBeDefined();
    const records = (await readFile(log, "utf8")).trim().split("\n").map((line: string) => JSON.parse(line));
    expect(records.some((record: { method: string }) => record.method === "session/prompt")).toBe(false);
  } finally { await agent.close(); await rm(dir, { recursive: true, force: true }); }
});

test("rejects history and a previous plan before dispatch", async () => {
  const dir = await mkdtemp(join(tmpdir(), "fake-agy-"));
  const log = join(dir, "log");
  const agent = await startAgent({ binary, cwd: dir, env: { ...process.env, FAKE_AGY_LOG: log, FAKE_AGY_MODE: "embedded-context" }, clientVersion: "test", permission: cancelledPermission });
  try {
    const session = await agent.newSession(dir);
    await expect(agent.prompt({ sessionId: session.sessionId, parts: [{ kind: "text", text: "current" }], previousPlan: "plan", ...{ history: "{}" }, signal: new AbortController().signal, onUpdate: () => {} })).rejects.toBeDefined();
    const records = (await readFile(log, "utf8")).trim().split("\n").map((line: string) => JSON.parse(line));
    expect(records.some((record: { method: string }) => record.method === "session/prompt")).toBe(false);
  } finally { await agent.close(); await rm(dir, { recursive: true, force: true }); }
});

test("returns the last usage size and clamps usage, or leaves it absent", async () => {
  const agent = await startAgent({ binary, cwd: tmpdir(), env: process.env, clientVersion: "test", permission: cancelledPermission });
  try {
    const session = await agent.newSession(tmpdir());
    const prompt = (text: string) => agent.prompt({ sessionId: session.sessionId, parts: [{ kind: "text", text }], onUpdate: () => {}, signal: new AbortController().signal });
    expect(await prompt("[usage:-3/100000]")).toMatchObject({ contextTokens: 0, contextWindow: 100_000 });
    expect(await prompt("[usage:3.9/200000]")).toMatchObject({ contextTokens: 3, contextWindow: 200_000 });
    const result = await prompt("[no-usage]");
    expect(result.contextTokens).toBeUndefined();
    expect(result.contextWindow).toBeUndefined();
  } finally { await agent.close(); }
});

test("classifies an unresolved binary", async () => {
  await expect(startAgent({ binary: undefined, cwd: tmpdir(), env: {}, clientVersion: "test", permission: async () => ({ outcome: { outcome: "cancelled" } }) })).rejects.toMatchObject({ reason: "not-found" });
  await expect(startAgent({ binary: "/path/that/does/not/exist", cwd: tmpdir(), env: {}, clientVersion: "test", permission: async () => ({ outcome: { outcome: "cancelled" } }) })).rejects.toMatchObject({ reason: "not-found" });
  await expect(startAgent({ binary: "./agy", cwd: tmpdir(), env: {}, clientVersion: "test", permission: async () => ({ outcome: { outcome: "cancelled" } }) })).rejects.toMatchObject({ reason: "not-found" });
});

const shortTimeout = 50;
const startupBudget = 2_000;
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const cancelledPermission = async () => ({ outcome: { outcome: "cancelled" as const } });

test("steers an outstanding prompt on the same session without losing updates", async () => {
  const agent = await startAgent({ binary, cwd: tmpdir(), env: { ...process.env, FAKE_AGY_MODE: "steer" }, clientVersion: "test", permission: cancelledPermission });
  try {
    const session = await agent.newSession(tmpdir());
    const updates: AgentUpdate[] = [];
    let send: ((text: string) => boolean) | undefined;
    let accepted: boolean | undefined;
    const result = await agent.prompt({ sessionId: session.sessionId, parts: [{ kind: "text", text: "hold for steering" }], signal: new AbortController().signal,
      onSteer: (steer: (text: string) => boolean) => { send = steer; return () => {}; },
      onUpdate: (update) => {
        updates.push(update);
        if (update.kind === "message" && update.text === "ready for steering") accepted = send?.("redirect to bravo");
      },
    });
    expect(result.stopReason).toBe("end_turn");
    expect(accepted).toBe(true);
    expect(updates).toContainEqual({ kind: "message", text: "redirect to bravo" });
    expect(send?.("too late")).toBe(false);
  } finally { await agent.close(); }
});

test("waits for every concurrent steer after the original reply", async () => {
  const dir = await mkdtemp(join(tmpdir(), "fake-agy-"));
  const log = join(dir, "log");
  const agent = await startAgent({ binary, cwd: dir, env: { ...process.env, FAKE_AGY_MODE: "steer", FAKE_AGY_LOG: log }, clientVersion: "test", permission: cancelledPermission });
  try {
    const session = await agent.newSession(dir);
    const updates: AgentUpdate[] = [];
    let send!: (text: string) => boolean;
    let accepted: boolean[] = [];
    let unregisters = 0;
    let unregisteredBeforeLastUpdate = false;
    await agent.prompt({ sessionId: session.sessionId, parts: [{ kind: "text", text: "[steer-many]" }], signal: new AbortController().signal,
      onSteer: (steer) => { send = steer; return () => { unregisters++; }; },
      onUpdate: (update) => {
        updates.push(update);
        if (update.kind === "message" && update.text === "[steer:first]") unregisteredBeforeLastUpdate = unregisters === 1;
        if (update.kind === "message" && update.text === "ready for many") {
          accepted = ["[steer:first]", "[steer:second]", "[steer:third]"].map(send);
        }
      },
    });
    expect(accepted).toEqual([true, true, true]);
    expect(unregisteredBeforeLastUpdate).toBe(true);
    expect(unregisters).toBe(1);
    expect(updates.filter((update) => update.kind === "message").map((update) => update.text)).toEqual(["ready for many", "[steer:second]", "[steer:third]", "[steer:first]"]);
    const records = (await readFile(log, "utf8")).trim().split("\n").map((line: string) => JSON.parse(line));
    const prompts = records.filter((entry: { method: string }) => entry.method === "session/prompt");
    expect(prompts.map((entry: { params: { sessionId: string } }) => entry.params.sessionId)).toEqual([session.sessionId, session.sessionId, session.sessionId, session.sessionId]);
    expect(prompts.slice(1).map((entry: { params: { prompt: { text: string }[] } }) => entry.params.prompt[0]?.text)).toEqual(["[steer:first]", "[steer:second]", "[steer:third]"]);
  } finally { await agent.close(); await rm(dir, { recursive: true, force: true }); }
});

test("does not offer steering without capability", async () => {
  const agent = await startAgent({ binary, cwd: tmpdir(), env: process.env, clientVersion: "test", permission: cancelledPermission });
  try {
    const session = await agent.newSession(tmpdir());
    let offered = false;
    await agent.prompt({ sessionId: session.sessionId, parts: [{ kind: "text", text: "hello" }], signal: new AbortController().signal, onUpdate: () => {}, onSteer: () => { offered = true; return () => {}; } });
    expect(offered).toBe(false);
  } finally { await agent.close(); }
});

test.each([["steer-version", true], ["steer-disabled", false], ["steer-version-prefix", true], ["steer-version-build", true], ["steer-version-prerelease", false]])("steering capability for %s", async (mode, expected) => {
  const agent = await startAgent({ binary, cwd: tmpdir(), env: { ...process.env, FAKE_AGY_MODE: mode }, clientVersion: "test", permission: cancelledPermission });
  try {
    const session = await agent.newSession(tmpdir());
    let offered = false;
    await agent.prompt({ sessionId: session.sessionId, parts: [{ kind: "text", text: "hello" }], signal: new AbortController().signal, onUpdate: () => {}, onSteer: () => { offered = true; return () => {}; } });
    expect(offered).toBe(expected);
  } finally { await agent.close(); }
});

test("cancels a steering turn once and closes admission", async () => {
  const dir = await mkdtemp(join(tmpdir(), "fake-agy-"));
  const log = join(dir, "log");
  const agent = await startAgent({ binary, cwd: dir, env: { ...process.env, FAKE_AGY_MODE: "steer", FAKE_AGY_LOG: log }, clientVersion: "test", permission: cancelledPermission });
  try {
    const session = await agent.newSession(dir);
    const controller = new AbortController();
    let send!: (text: string) => boolean;
    let afterAbort: boolean | undefined;
    const result = await agent.prompt({ sessionId: session.sessionId, parts: [{ kind: "text", text: "[steer-many]" }], signal: controller.signal,
      onSteer: (steer) => { send = steer; return () => {}; },
      onUpdate: (update) => {
        if (update.kind === "message" && update.text === "ready for many") {
          send("[steer:first]");
          controller.abort();
          afterAbort = send("[steer:second]");
        }
      },
    });
    expect(result.stopReason).toBe("cancelled");
    expect(afterAbort).toBe(false);
    const records = (await readFile(log, "utf8")).trim().split("\n").map((line: string) => JSON.parse(line));
    expect(records.filter((entry: { method: string }) => entry.method === "session/cancel")).toHaveLength(1);
  } finally { await agent.close(); await rm(dir, { recursive: true, force: true }); }
});

test("fails a turn if an accepted steer fails", async () => {
  const agent = await startAgent({ binary, cwd: tmpdir(), env: { ...process.env, FAKE_AGY_MODE: "steer" }, clientVersion: "test", permission: cancelledPermission });
  try {
    const session = await agent.newSession(tmpdir());
    let send!: (text: string) => boolean;
    await expect(agent.prompt({ sessionId: session.sessionId, parts: [{ kind: "text", text: "[steer-many]" }], signal: new AbortController().signal,
      onSteer: (steer) => { send = steer; return () => {}; },
      onUpdate: (update) => { if (update.kind === "message" && update.text === "ready for many") send("[steer:fail]"); },
    })).rejects.toBeDefined();
    expect(send("late")).toBe(false);
  } finally { await agent.close(); }
});

test.each(["refusal", "cancelled", "max_tokens"])("fails and cancels the original when a steer returns %s", async (reason) => {
  const dir = await mkdtemp(join(tmpdir(), "fake-agy-"));
  const log = join(dir, "log");
  const agent = await startAgent({ binary, cwd: dir, env: { ...process.env, FAKE_AGY_MODE: "steer", FAKE_AGY_LOG: log }, clientVersion: "test", permission: cancelledPermission });
  try {
    const session = await agent.newSession(dir);
    let send!: (text: string) => boolean;
    await expect(agent.prompt({ sessionId: session.sessionId, parts: [{ kind: "text", text: "[steer-many]" }], signal: new AbortController().signal,
      onSteer: (steer) => { send = steer; return () => {}; },
      onUpdate: (update) => { if (update.kind === "message" && update.text === "ready for many") send(`[steer:${reason}]`); },
    })).rejects.toBeDefined();
    const records = (await readFile(log, "utf8")).trim().split("\n").map((line: string) => JSON.parse(line));
    expect(records.filter((entry: { method: string }) => entry.method === "session/cancel")).toHaveLength(1);
  } finally { await agent.close(); await rm(dir, { recursive: true, force: true }); }
});

test("uses the largest reported concurrent usage without summing overlapping counts", async () => {
  const agent = await startAgent({ binary, cwd: tmpdir(), env: { ...process.env, FAKE_AGY_MODE: "steer" }, clientVersion: "test", permission: cancelledPermission });
  try {
    const session = await agent.newSession(tmpdir());
    let send!: (text: string) => boolean;
    const result = await agent.prompt({ sessionId: session.sessionId, parts: [{ kind: "text", text: "[steer-usage]" }], signal: new AbortController().signal,
      onSteer: (steer) => { send = steer; return () => {}; },
      onUpdate: (update) => { if (update.kind === "message" && update.text === "ready for many") send("[steer:usage]"); },
    });
    expect(result.usage).toEqual({ output: 8, thought: 2 });
  } finally { await agent.close(); }
});

test("fails when a steer is refused after the original has finished", async () => {
  const agent = await startAgent({ binary, cwd: tmpdir(), env: { ...process.env, FAKE_AGY_MODE: "steer" }, clientVersion: "test", permission: cancelledPermission });
  try {
    const session = await agent.newSession(tmpdir());
    let send!: (text: string) => boolean;
    await expect(agent.prompt({ sessionId: session.sessionId, parts: [{ kind: "text", text: "[steer-many]" }], signal: new AbortController().signal,
      onSteer: (steer) => { send = steer; return () => {}; },
      onUpdate: (update) => { if (update.kind === "message" && update.text === "ready for many") send("[steer:late-refusal]"); },
    })).rejects.toBeDefined();
  } finally { await agent.close(); }
});

test("terminates an agent that ignores cancellation after a steer fails", async () => {
  let controlTimeoutMs = startupBudget;
  const agent = await startAgent({ binary, cwd: tmpdir(), env: { ...process.env, FAKE_AGY_MODE: "steer" }, clientVersion: "test", permission: cancelledPermission, get controlTimeoutMs() { return controlTimeoutMs; } });
  try {
    const session = await agent.newSession(tmpdir());
    controlTimeoutMs = shortTimeout;
    let send!: (text: string) => boolean;
    await expect(agent.prompt({ sessionId: session.sessionId, parts: [{ kind: "text", text: "[steer-ignore]" }], signal: new AbortController().signal,
      onSteer: (steer) => { send = steer; return () => {}; },
      onUpdate: (update) => { if (update.kind === "message" && update.text === "ready for many") send("[steer:fail]"); },
    })).rejects.toBeDefined();
    await agent.closed;
  } finally { await agent.close(); }
});

test.each([
  ["original failure", "[steer-reject]", "[steer:reject-original]"],
  ["late steer refusal", "[steer-many]", "[steer:late-refusal]"],
])("cancels and drains all accepted requests after %s", async (_label, initial, failure) => {
  const dir = await mkdtemp(join(tmpdir(), "fake-agy-"));
  const log = join(dir, "log");
  let controlTimeoutMs = startupBudget;
  const agent = await startAgent({ binary, cwd: dir, env: { ...process.env, FAKE_AGY_MODE: "steer", FAKE_AGY_LOG: log }, clientVersion: "test", permission: cancelledPermission, get controlTimeoutMs() { return controlTimeoutMs; } });
  try {
    const session = await agent.newSession(dir);
    controlTimeoutMs = shortTimeout;
    let send!: (text: string) => boolean;
    await expect(agent.prompt({ sessionId: session.sessionId, parts: [{ kind: "text", text: initial }], signal: new AbortController().signal,
      onSteer: (steer) => { send = steer; return () => {}; },
      onUpdate: (update) => { if (update.kind === "message" && update.text === "ready for many") { send("[steer:hang]"); send(failure); } },
    })).rejects.toBeDefined();
    expect(await Promise.race([agent.closed.then(() => "closed"), wait(300).then(() => "open")])).toBe("closed");
    const records = (await readFile(log, "utf8")).trim().split("\n").map((line: string) => JSON.parse(line));
    expect(records.filter((entry: { method: string }) => entry.method === "session/cancel")).toHaveLength(1);
  } finally { await agent.close(); await rm(dir, { recursive: true, force: true }); }
});

test("keeps updates until cancelled steers settle after a late refusal", async () => {
  const agent = await startAgent({ binary, cwd: tmpdir(), env: { ...process.env, FAKE_AGY_MODE: "steer" }, clientVersion: "test", permission: cancelledPermission });
  try {
    const session = await agent.newSession(tmpdir());
    let send!: (text: string) => boolean;
    const updates: AgentUpdate[] = [];
    await expect(agent.prompt({ sessionId: session.sessionId, parts: [{ kind: "text", text: "[steer-many]" }], signal: new AbortController().signal,
      onSteer: (steer) => { send = steer; return () => {}; },
      onUpdate: (update) => {
        updates.push(update);
        if (update.kind === "message" && update.text === "ready for many") { send("[steer:drain]"); send("[steer:late-refusal]"); }
      },
    })).rejects.toBeDefined();
    expect(updates).toContainEqual({ kind: "message", text: "steer drained" });
    await agent.setModel(session.sessionId, "gemini-4-neon-high");
  } finally { await agent.close(); }
});

test.skipIf(process.platform === "win32")("times out initialization and terminates the child", async () => {
  const dir = await mkdtemp(join(tmpdir(), "fake-agy-"));
  const log = join(dir, "log");
  // This deadline starts before Bun loads the fixture. Leave room for a cold start.
  try {
    await expect(startAgent({ binary, cwd: dir, env: { ...process.env, FAKE_AGY_LOG: log, FAKE_AGY_MODE: "silent-init" }, clientVersion: "test", permission: cancelledPermission, controlTimeoutMs: 350 })).rejects.toMatchObject({ reason: "unresponsive" });
    const [startup, initialize] = (await readFile(log, "utf8")).trimEnd().split("\n");
    expect(initialize && JSON.parse(initialize).method).toBe("initialize");
    const pid: number = JSON.parse(startup!).params.pid;
    expect(() => process.kill(pid, 0)).toThrow();
  } finally {
    try {
      const pid: number = JSON.parse((await readFile(log, "utf8")).split("\n")[0]!).params.pid;
      process.kill(-pid, "SIGKILL");
    } catch { /* Already exited. */ }
    await rm(dir, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === "win32")("reaps a child that exits during initialization", async () => {
  const dir = await mkdtemp(join(tmpdir(), "fake-agy-"));
  const log = join(dir, "log");
  try {
    await expect(startAgent({ binary, cwd: dir, env: { ...process.env, FAKE_AGY_LOG: log, FAKE_AGY_MODE: "exit-init" }, clientVersion: "test", permission: cancelledPermission, controlTimeoutMs: 500 })).rejects.toMatchObject({ reason: "exited" });
    const pid: number = JSON.parse((await readFile(log, "utf8")).split("\n")[0]!).params.pid;
    expect(() => process.kill(pid, 0)).toThrow();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("terminates the child after an initialization auth error", async () => {
  const dir = await mkdtemp(join(tmpdir(), "fake-agy-"));
  const log = join(dir, "log");
  try {
    await expect(startAgent({ binary, cwd: dir, env: { ...process.env, FAKE_AGY_LOG: log, FAKE_AGY_MODE: "auth-init" }, clientVersion: "test", permission: cancelledPermission, controlTimeoutMs: 500 })).rejects.toMatchObject({ reason: "auth-required" });
    const pid: number = JSON.parse((await readFile(log, "utf8")).split("\n")[0]!).params.pid;
    expect(() => process.kill(pid, 0)).toThrow();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("closing a connection releases a pending prompt and is idempotent", async () => {
  const agent = await startAgent({ binary, cwd: tmpdir(), env: process.env, clientVersion: "test", permission: cancelledPermission });
  const session = await agent.newSession(tmpdir());
  let received!: () => void;
  const first = new Promise<void>((resolve) => { received = resolve; });
  const prompt = agent.prompt({ sessionId: session.sessionId, parts: [{ kind: "text", text: "[ignore-cancel]" }], signal: new AbortController().signal, onUpdate: received });
  const failure = prompt.catch((error: unknown) => error);
  await first;
  await Promise.all([agent.close(), agent.close()]);
  expect(await failure).toMatchObject({ reason: "exited" });
});

test("bounds session creation without killing the child", async () => {
  let controlTimeoutMs = startupBudget;
  const agent = await startAgent({ binary, cwd: tmpdir(), env: { ...process.env, FAKE_AGY_MODE: "silent-new" }, clientVersion: "test", permission: cancelledPermission, get controlTimeoutMs() { return controlTimeoutMs; } });
  try {
    controlTimeoutMs = shortTimeout;
    await expect(agent.newSession(tmpdir())).rejects.toMatchObject({ reason: "unresponsive" });
    controlTimeoutMs = startupBudget;
    await agent.setModel("unused", "gemini-4-neon-high");
  } finally { await agent.close(); }
});

test.skipIf(process.platform === "win32")("closed waits for teardown when stdout closes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "fake-agy-"));
  const log = join(dir, "log");
  const agent = await startAgent({ binary, cwd: dir, env: { ...process.env, FAKE_AGY_LOG: log, FAKE_AGY_MODE: "close-stdout" }, clientVersion: "test", permission: cancelledPermission });
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  try {
    const request = agent.newSession(dir).catch((error: unknown) => error);
    const deadline = new Promise<string>((resolve) => { watchdog = setTimeout(() => resolve("hung"), 2 * TERMINATION_GRACE_MS + 500); });
    const result = await Promise.race([agent.closed.then(() => "closed"), deadline]);
    expect(result).toBe("closed");
    const pid: number = JSON.parse((await readFile(log, "utf8")).split("\n")[0]!).params.pid;
    expect(() => process.kill(pid, 0)).toThrow();
    expect(await request).toMatchObject({ reason: "exited" });
  } finally {
    clearTimeout(watchdog);
    await agent.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("closing a session rejects its pending prompt and ignores late updates", async () => {
  const agent = await startAgent({ binary, cwd: tmpdir(), env: process.env, clientVersion: "test", permission: cancelledPermission });
  try {
    const session = await agent.newSession(tmpdir());
    const updates: AgentUpdate[] = [];
    let received!: () => void;
    const first = new Promise<void>((resolve) => { received = resolve; });
    const pending = agent.prompt({ sessionId: session.sessionId, parts: [{ kind: "text", text: "[ignore-cancel]" }], signal: new AbortController().signal, onUpdate: (update) => { updates.push(update); received(); } }).catch((error: unknown) => error);
    await first;
    await agent.closeSession(session.sessionId);
    const result = await Promise.race([pending, wait(500).then(() => "hung")]);
    expect(result).toMatchObject({ reason: "other", message: "The Antigravity conversation was closed." });
    expect(updates).toHaveLength(1);
  } finally { await agent.close(); }
});

test("malformed updates never expose their payload to console", async () => {
  const agent = await startAgent({ binary, cwd: tmpdir(), env: process.env, clientVersion: "test", permission: cancelledPermission });
  const output: unknown[][] = [];
  const original = [console.log, console.warn, console.error] as const;
  console.log = console.warn = console.error = (...args: unknown[]) => { output.push(args); };
  try {
    const session = await agent.newSession(tmpdir());
    await agent.prompt({ sessionId: session.sessionId, parts: [{ kind: "text", text: "[bad-update]" }], signal: new AbortController().signal, onUpdate: () => {} });
    expect(JSON.stringify(output)).not.toContain("SECRET-PAYLOAD");
    expect(JSON.stringify(output)).not.toContain("987654321");
  } finally {
    [console.log, console.warn, console.error] = original;
    await agent.close();
  }
});

test("withdrawn permissions abort their handler and ignore a late answer", async () => {
  const dir = await mkdtemp(join(tmpdir(), "fake-agy-"));
  const log = join(dir, "log");
  let captured: AbortSignal | undefined;
  let finish!: (response: { outcome: { outcome: "selected"; optionId: string } }) => void;
  const permission = async (_request: unknown, signal: AbortSignal) => {
    captured = signal;
    return await new Promise<{ outcome: { outcome: "selected"; optionId: string } }>((resolve) => { finish = resolve; });
  };
  const agent = await startAgent({ binary, cwd: dir, env: { ...process.env, FAKE_AGY_LOG: log }, clientVersion: "test", permission });
  try {
    const session = await agent.newSession(tmpdir());
    const updates: AgentUpdate[] = [];
    const result = await agent.prompt({ sessionId: session.sessionId, parts: [{ kind: "text", text: "[permission-withdraw]" }], signal: new AbortController().signal, onUpdate: (update) => updates.push(update) });
    expect(result.stopReason).toBe("end_turn");
    expect(captured?.aborted).toBe(true);
    expect(updates).toContainEqual({ kind: "message", text: "permission: withdrawn" });
    finish({ outcome: { outcome: "selected", optionId: "allow_once" } });
    await wait(20);
    expect(updates.filter((update) => update.kind === "message" && update.text === "permission: withdrawn")).toHaveLength(1);
    const entries = (await readFile(log, "utf8")).trim().split("\n").map((line: string) => JSON.parse(line));
    expect(entries.filter((entry: { method: string }) => entry.method === "permission-response").map((entry: { params: unknown }) => entry.params)).toEqual([{ outcome: "cancelled" }]);
  } finally { await agent.close(); await rm(dir, { recursive: true, force: true }); }
});

test("connection death aborts a pending permission handler", async () => {
  let captured: AbortSignal | undefined;
  const agent = await startAgent({ binary, cwd: tmpdir(), env: process.env, clientVersion: "test", permission: async (_request, signal) => {
    captured = signal;
    return await new Promise<never>(() => {});
  } });
  try {
    const session = await agent.newSession(tmpdir());
    await expect(agent.prompt({ sessionId: session.sessionId, parts: [{ kind: "text", text: "[permission-then-die]" }], signal: new AbortController().signal, onUpdate: () => {} })).rejects.toMatchObject({ reason: "exited" });
    await agent.closed;
    expect(captured?.aborted).toBe(true);
  } finally { await agent.close(); }
});

test("drops non-finite and nonnumeric update values", async () => {
  const agent = await startAgent({ binary, cwd: tmpdir(), env: process.env, clientVersion: "test", permission: cancelledPermission });
  try {
    const session = await agent.newSession(tmpdir());
    const updates: AgentUpdate[] = [];
    const result = await agent.prompt({ sessionId: session.sessionId, parts: [{ kind: "text", text: "[bad-number]" }], signal: new AbortController().signal, onUpdate: (update) => updates.push(update) });
    expect(result.contextTokens).toBeUndefined();
    expect(updates).toContainEqual({ kind: "tool-call-update", call: { toolCallId: "bad-line", locations: [{ path: "/x" }] } });
    const badUsage = await agent.prompt({ sessionId: session.sessionId, parts: [{ kind: "text", text: "[bad-usage]" }], signal: new AbortController().signal, onUpdate: () => {} });
    expect(badUsage.usage).toBeUndefined();
  } finally { await agent.close(); }
});

test("cancels a slow prompt and waits for its answer", async () => {
  const dir = await mkdtemp(join(tmpdir(), "fake-agy-"));
  const log = join(dir, "log");
  const agent = await startAgent({ binary, cwd: dir, env: { ...process.env, FAKE_AGY_LOG: log }, clientVersion: "test", permission: async () => ({ outcome: { outcome: "cancelled" } }) });
  try {
    const session = await agent.newSession(dir);
    const controller = new AbortController();
    const result = await agent.prompt({ sessionId: session.sessionId, parts: [{ kind: "text", text: "[slow]" }], signal: controller.signal, onUpdate: () => controller.abort() });
    expect(result.stopReason).toBe("cancelled");
    const records = (await readFile(log, "utf8")).trim().split("\n").map((line: string) => JSON.parse(line));
    expect(records.filter((record: { method: string }) => record.method === "session/cancel")).toHaveLength(1);
  } finally { await agent.close(); await rm(dir, { recursive: true, force: true }); }
});

test("detects an agent dying during a prompt", async () => {
  const agent = await startAgent({ binary, cwd: tmpdir(), env: process.env, clientVersion: "test", permission: async () => ({ outcome: { outcome: "cancelled" } }) });
  const session = await agent.newSession(tmpdir());
  try {
    await expect(agent.prompt({ sessionId: session.sessionId, parts: [{ kind: "text", text: "[die]" }], signal: new AbortController().signal, onUpdate: () => {} })).rejects.toMatchObject({ reason: "exited" });
    await agent.closed;
  } finally { await agent.close(); }
});

test("preserves images, diffs, permission answers and resumed sessions", async () => {
  const dir = await mkdtemp(join(tmpdir(), "fake-agy-"));
  const log = join(dir, "log");
  const options = { binary, cwd: dir, env: { ...process.env, FAKE_AGY_LOG: log, FAKE_AGY_STATE: join(dir, "state") }, clientVersion: "test", permission: async () => ({ outcome: { outcome: "selected" as const, optionId: "allow_once" } }) };
  const first = await startAgent(options);
  const session = await first.newSession(dir);
  const updates: AgentUpdate[] = [];
  try {
    await first.prompt({ sessionId: session.sessionId, parts: [{ kind: "text", text: "[edit] [permission:execute]" }, { kind: "image", data: "aGk=", mimeType: "image/png" }], signal: new AbortController().signal, onUpdate: (update) => updates.push(update) });
    expect(updates).toContainEqual({ kind: "message", text: "permission: allow_once" });
    expect(updates).toContainEqual({ kind: "tool-call-update", call: { toolCallId: "call-1", status: "completed", content: [{ type: "diff", path: "/repo/a", oldText: "old", newText: "new" }] } });
    expect(updates.some((update) => update.kind === "tool-call" && update.call.locations?.[0]?.line === 2)).toBe(true);
  } finally { await first.close(); }
  const second = await startAgent(options);
  try {
    expect((await second.resumeSession(session.sessionId, dir)).models).toEqual(session.models);
    await expect(second.resumeSession("missing", dir)).rejects.toBeDefined();
    const records = (await readFile(log, "utf8")).trim().split("\n").map((line: string) => JSON.parse(line));
    expect(records.find((record: { method: string }) => record.method === "session/prompt").params.prompt[1]).toEqual({ type: "image", data: "aGk=", mimeType: "image/png" });
  } finally { await second.close(); await rm(dir, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("close terminates the agent and its grandchild", async () => {
  const dir = await mkdtemp(join(tmpdir(), "fake-agy-"));
  const log = join(dir, "log");
  const agent = await startAgent({ binary, cwd: dir, env: { ...process.env, FAKE_AGY_LOG: log }, clientVersion: "test", permission: async () => ({ outcome: { outcome: "cancelled" } }) });
  let grandchild: number | undefined;
  try {
    const session = await agent.newSession(dir);
    await agent.prompt({ sessionId: session.sessionId, parts: [{ kind: "text", text: "[spawn-child]" }], signal: new AbortController().signal, onUpdate: (update) => {
      if (update.kind === "message" && update.text.startsWith("child: ")) grandchild = Number(update.text.slice(7));
    } });
    expect(grandchild).toBeDefined();
    const records = (await readFile(log, "utf8")).trim().split("\n").map((line: string) => JSON.parse(line));
    const agentPid: number = records[0].params.pid;
    await agent.close();
    expect(() => process.kill(agentPid, 0)).toThrow();
    expect(() => process.kill(grandchild!, 0)).toThrow();
  } finally { await agent.close(); await rm(dir, { recursive: true, force: true }); }
}, 5000);
