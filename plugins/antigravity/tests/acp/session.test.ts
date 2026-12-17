import { expect, test } from "bun:test";
import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";
import type { AgentConnection, AgentSession, AgentUpdate, ConversationState, PermissionOutcome, SessionLayerOptions, TurnRequest, TurnResult } from "../../src/plugin/types.js";
import { AgentFailure } from "../../src/plugin/types.js";
import { createSessionLayer } from "../../src/plugin/acp/session.js";
import { createSteering, type SteeringHandler } from "../../src/plugin/steering.js";
import { createConversationStore, noteConnection } from "../../src/plugin/conversation-store.js";
import { ConversationLost } from "../../src/plugin/continuity/checkpoint.js";
import type { PluginContext } from "../../src/plugin/host.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const result: TurnResult = { stopReason: "end_turn", usage: undefined, contextTokens: undefined };
const models = [{ slug: "model", name: "Model" }];
const request = (sessionID: string, slug = "model"): TurnRequest => ({ sessionID, agent: "build", slug, prompt: [{ kind: "text", text: sessionID }] });
const permission = (sessionId: string): RequestPermissionRequest => ({
  sessionId, toolCall: { toolCallId: "tool", kind: "edit", title: "edit" },
  options: [{ kind: "allow_once", optionId: "allow", name: "Allow" }, { kind: "reject_once", optionId: "reject", name: "Reject" }],
});

class FakeConnection implements AgentConnection {
  readonly exit = deferred<void>();
  readonly closed = this.exit.promise;
  readonly calls: string[] = [];
  readonly prompts: Array<{ input: Parameters<AgentConnection["prompt"]>[0]; response: ReturnType<typeof deferred<TurnResult>> }> = [];
  resumeFails = false;
  nextId = 0;
  server?: Parameters<AgentConnection["newSession"]>[1];
  async newSession(_cwd?: string, server?: Parameters<AgentConnection["newSession"]>[1]): Promise<AgentSession> {
    this.server = server;
    const sessionId = `acp-${++this.nextId}`;
    this.calls.push(`new ${sessionId}`);
    return { sessionId, models, currentModel: "model" };
  }
  async resumeSession(sessionId: string, _cwd?: string, server?: Parameters<AgentConnection["resumeSession"]>[2]): Promise<AgentSession> {
    this.server = server;
    this.calls.push(`resume ${sessionId}`);
    if (this.resumeFails) throw new Error("resume");
    return { sessionId, models, currentModel: "model" };
  }
  async setModel(id: string, slug: string) { this.calls.push(`model ${id} ${slug}`); }
  async closeSession(id: string) { this.calls.push(`close ${id}`); }
  prompt(input: Parameters<AgentConnection["prompt"]>[0]) {
    this.calls.push(`prompt ${input.sessionId}`);
    const response = deferred<TurnResult>();
    this.prompts.push({ input, response });
    return response.promise;
  }
  async close() { this.calls.push("exit"); }
}

function setup(timing: { cancelDeadlineMs?: number; permissionDrainMs?: number; closeDeadlineMs?: number; steeringDrainMs?: number } = { cancelDeadlineMs: 20 }) {
  const connections: FakeConnection[] = [];
  const stored = new Map<string, string>();
  const checks: Parameters<SessionLayerOptions["askPermission"]>[0][] = [];
  const warnings: string[] = [];
  const reported: (readonly { slug: string; name: string }[])[] = [];
  let ask: (check: Parameters<SessionLayerOptions["askPermission"]>[0], signal: AbortSignal) => Promise<PermissionOutcome> = async () => "allowed";
  const handlers: Array<(request: RequestPermissionRequest, signal: AbortSignal) => Promise<unknown>> = [];
  const layer = createSessionLayer({
    warn: (message) => { warnings.push(message); },
    directory: "/repo",
    connect: async (input) => { handlers.push(input.permission); const connection = new FakeConnection(); connections.push(connection); return connection; },
    store: {
      get: async (id) => stored.get(id),
      set: async (id, value) => { stored.set(id, value); },
      remove: async (id) => { stored.delete(id); },
    },
    askPermission: (check, signal) => { checks.push(check); return ask(check, signal); },
    onModels: (value) => { reported.push(value); },
  }, timing);
  return { layer, connections, stored, checks, warnings, reported, handlers, permit: (value: RequestPermissionRequest, incoming = new AbortController().signal) => handlers.at(-1)!(value, incoming), setAsk: (value: typeof ask) => { ask = value; } };
}

function observer() {
  const states: ConversationState[] = [];
  const updates: AgentUpdate[] = [];
  return { states, updates, onConversation: (state: ConversationState) => { states.push(state); }, onUpdate: (update: AgentUpdate) => { updates.push(update); }, beforePrompt: async () => {} };
}
async function tick() { await new Promise((resolve) => setTimeout(resolve, 0)); }
const signal = () => new AbortController().signal;

test.each([false, true])("lost continuity recovers on rotate=%s", async (rotate) => {
  const { layer, connections, stored } = setup();
  const first = layer.run(request("chat"), observer(), signal());
  await tick();
  const connection = connections[0]!;
  connection.prompts[0]!.response.resolve(result);
  await first;
  if (rotate) Object.assign(connection, { canRebind: true, supportsHttp: true });
  const fresh: boolean[] = [];
  let replacedBridge: string | undefined;
  const continuity = { marker: "turn", prepare: async (peer: { fresh: boolean }) => {
    fresh.push(peer.fresh);
    if (fresh.length === 1) {
      replacedBridge = connection.server?.name;
      throw new ConversationLost();
    }
    return { history: undefined, partial: false, remaining: 0, recordSteer: async () => {}, reserve: async () => async () => {} };
  } };
  const current = layer.run({
    ...request("chat"), continuity,
    ...(rotate ? { native: { tools: [{ type: "function" as const, name: "example", inputSchema: { type: "object" } }], emit() {} } } : {}),
  }, observer(), signal());
  await tick();
  expect(fresh).toEqual([false, true]);
  expect(connection.calls).toContain("close acp-1");
  expect(stored.get("chat")).toBe("acp-2");
  const prompt = connection.prompts[1]!;
  if (rotate) {
    const server = connection.server!;
    expect(server.name).not.toBe(replacedBridge);
    const response = await fetch(server.url, {
      method: "POST", headers: { authorization: server.headers[0]!.value },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      signal: AbortSignal.timeout(2000),
    });
    expect(await response.json()).toHaveProperty("result");
  }
  prompt.input.onUpdate({ kind: "message", text: "answer" });
  prompt.input.onUpdate({ kind: "message", text: "again" });
  prompt.response.resolve(result);
  await current;
  await layer.close();
});

test("a second lost continuity error propagates without another retry", async () => {
  const { layer, connections } = setup();
  let attempts = 0;
  const error = new ConversationLost();
  const continuity = { marker: "turn", prepare: async () => { attempts++; throw error; } };
  expect(await layer.run({ ...request("chat"), continuity }, observer(), signal()).catch(value => value)).toBe(error);
  expect(attempts).toBe(2);
  expect(connections[0]!.prompts).toHaveLength(0);
  await layer.close();
});

test("recovery cannot remove a replacement binding while its old session closes", async () => {
  const { layer, connections, stored } = setup();
  const first = layer.run(request("chat"), observer(), signal());
  await tick();
  const connection = connections[0]!;
  connection.prompts[0]!.response.resolve(result);
  await first;
  const entered = deferred<void>();
  const release = deferred<void>();
  connection.closeSession = async (id) => {
    connection.calls.push(`close ${id}`);
    if (id === "acp-1") { entered.resolve(); await release.promise; }
  };
  const continuity = { marker: "turn", prepare: async () => { throw new ConversationLost(); } };
  const lost = layer.run({ ...request("chat"), continuity }, observer(), signal()).catch(error => error);
  await entered.promise;
  await layer.remove("chat");
  const replacement = layer.run(request("chat"), observer(), signal());
  await tick();
  const active = connections.at(-1)!;
  active.prompts.at(-1)!.response.resolve(result);
  await replacement;
  const binding = stored.get("chat");
  expect(binding).toBeDefined();
  release.resolve();
  expect(await lost).toMatchObject({ name: "AbortError" });
  expect(stored.get("chat")).toBe(binding);
  await layer.close();
});

test("held marker follows only the same live session and clears on removal", async () => {
  const { layer, connections } = setup();
  const seen: (string | undefined)[] = [];
  const continuity = { marker: "turn", prepare: async (peer: { held?: string }) => {
    seen.push(peer.held);
    return { history: undefined, partial: false, remaining: 0, recordSteer: async () => {}, reserve: async () => async () => {} };
  } };
  const run = () => layer.run({ ...request("chat"), continuity }, observer(), signal());
  const first = run(); await tick();
  connections[0]!.prompts[0]!.response.resolve(result); await first;
  const second = run(); await tick();
  connections[0]!.prompts[1]!.response.resolve(result); await second;
  connections[0]!.exit.resolve(); await tick();
  const third = run(); await tick();
  connections[1]!.prompts[0]!.response.resolve(result); await third;
  await layer.remove("chat");
  const fourth = run(); await tick();
  connections.at(-1)!.prompts.at(-1)!.response.resolve(result); await fourth;
  expect(seen).toEqual([undefined, "turn", undefined, undefined]);
  await layer.close();
});

test("a failed page claim cannot dispatch an empty prompt", async () => {
  const { layer, connections } = setup();
  const current = observer();
  let restored = false;
  const outcome = layer.run(request("chat"), {
    ...current,
    beforePrompt: async () => async () => { restored = true; },
    claimPages: async () => [],
  }, signal()).catch((error: unknown) => error);
  expect(await outcome).toBeInstanceOf(Error);
  expect(connections[0]?.prompts).toHaveLength(0);
  expect(restored).toBe(true);
  await layer.close();
});

test("removing a session aborts its in-flight claim and does not prompt", async () => {
  const { layer, connections } = setup();
  const entered = deferred<void>();
  const aborted = deferred<void>();
  let claims = 0;
  const running = layer.run(request("chat"), {
    ...observer(),
    claimPages: async (claimSignal) => {
      claims++;
      entered.resolve();
      if (!claimSignal.aborted) await new Promise<void>((resolve) => claimSignal.addEventListener("abort", () => resolve(), { once: true }));
      aborted.resolve();
      return [{ kind: "text", text: "claimed" }];
    },
  }, signal()).catch((error: unknown) => error);
  await entered.promise;
  await layer.remove("chat");
  await aborted.promise;
  expect(await running).toBeInstanceOf(Error);
  expect(connections[0]?.prompts).toHaveLength(0);
  expect(claims).toBe(1);
  await layer.close();
});

test("serializes three turns after a failed middle turn and switches models", async () => {
  const { layer, connections } = setup();
  const a = observer(); const b = observer(); const c = observer();
  const first = layer.run(request("chat"), a, signal());
  const second = layer.run(request("chat", "other"), b, signal());
  const third = layer.run(request("chat", "other"), c, signal());
  const middleFailure = new Error("middle");
  const rejected = second.catch((error: unknown) => error);
  await tick();
  const connection = connections[0]!;
  expect(connection.prompts).toHaveLength(1);
  connection.prompts[0]!.response.resolve(result);
  await first; await tick();
  connection.prompts[1]!.response.reject(middleFailure);
  expect(await rejected).toBe(middleFailure); await tick();
  connection.prompts[2]!.response.resolve(result);
  await third;
  expect([a.states, b.states, c.states]).toEqual([["fresh"], ["continued"], ["continued"]]);
  expect(connection.calls).toEqual(["new acp-1", "prompt acp-1", "model acp-1 other", "prompt acp-1", "prompt acp-1"]);
});

test("different sessions prompt concurrently on one connection", async () => {
  const { layer, connections } = setup();
  const a = layer.run(request("a"), observer(), signal());
  const b = layer.run(request("b"), observer(), signal());
  await tick();
  expect(connections).toHaveLength(1);
  expect(connections[0]!.prompts).toHaveLength(2);
  for (const prompt of connections[0]!.prompts) prompt.response.resolve(result);
  await Promise.all([a, b]);
});

test("resumes saved conversations and replaces a failed resume", async () => {
  const { layer, connections, stored, reported } = setup();
  stored.set("a", "saved");
  const firstObserver = observer();
  const first = layer.run(request("a"), firstObserver, signal());
  await tick(); connections[0]!.prompts[0]!.response.resolve(result); await first;
  expect(firstObserver.states).toEqual(["resumed"]);
  connections[0]!.exit.resolve(); await tick();
  stored.set("b", "old");
  const next = layer.listModels(); await next;
  connections[1]!.resumeFails = true;
  const secondObserver = observer();
  const second = layer.run(request("b"), secondObserver, signal());
  await tick(); connections[1]!.prompts[0]!.response.resolve(result); await second;
  expect(secondObserver.states).toEqual(["fresh"]);
  expect(stored.get("b")).toBe("acp-2");
  expect(reported).toHaveLength(3);
});

test("does not resume when the connection explicitly lacks resume support", async () => {
  const { layer, connections, stored } = setup();
  await layer.listModels();
  stored.set("a", "saved");
  Object.assign(connections[0]!, { supportsResume: false });
  const seen = observer();
  const turn = layer.run(request("a"), seen, signal());
  await tick();
  expect(connections[0]!.calls).not.toContain("resume saved");
  expect(seen.states).toEqual(["fresh"]);
  connections[0]!.prompts[0]!.response.resolve(result);
  await turn;
  await layer.close();
});

test("cached conversations are not reused after their stored ownership changes", async () => {
  const { layer, connections, stored } = setup();
  const first = layer.run(request("a"), observer(), signal());
  await tick();
  connections[0]!.prompts[0]!.response.resolve(result);
  await first;
  stored.delete("a");
  const next = layer.run(request("a"), observer(), signal());
  await tick();
  expect(connections[0]!.prompts[1]!.input.sessionId).not.toBe("acp-1");
  connections[0]!.prompts[1]!.response.resolve(result);
  await next;
  await layer.close();
});

test("a moved session cannot finish an in-flight resume or overwrite its new binding", async () => {
  const { layer, connections, stored } = setup();
  await layer.listModels();
  stored.set("a", "saved");
  const opening = deferred<AgentSession>();
  connections[0]!.resumeSession = () => opening.promise;
  const turn = layer.run(request("a"), observer(), signal()).catch((error: unknown) => error);
  await tick();
  stored.set("a", "new-owner");
  opening.resolve({ sessionId: "saved", models, currentModel: "model" });
  await tick();
  connections[0]!.prompts[0]?.response.resolve(result);
  expect(await turn).toMatchObject({ name: "AbortError" });
  expect(stored.get("a")).toBe("new-owner");
  expect(connections[0]!.prompts).toHaveLength(0);
  await layer.close();
});

test("an account change during a binding write prevents prompt dispatch", async () => {
  const values = new Map<string, unknown>();
  const entered = deferred<void>();
  const release = deferred<void>();
  const storage: PluginContext["storage"] = {
    async get(key) { return values.get(key) as Awaited<ReturnType<PluginContext["storage"]["get"]>>; },
    async set(key, value) {
      if (key === "conversation:a") { entered.resolve(); await release.promise; }
      values.set(key, value);
    },
    async remove(key) { values.delete(key); },
  };
  const connection = new FakeConnection();
  const layer = createSessionLayer({
    directory: "/repo", connect: async () => connection, store: createConversationStore(storage, "/repo"),
    askPermission: async () => "allowed", onModels() {},
  });
  const turn = layer.run(request("a"), observer(), signal()).catch((error: unknown) => error);
  await entered.promise;
  await noteConnection(storage, "removed");
  release.resolve();
  await tick();
  connection.prompts[0]?.response.resolve(result);
  expect(await turn).toBeInstanceOf(Error);
  expect(connection.prompts).toHaveLength(0);
  await layer.close();
});

test("a later turn opens a fresh conversation after the account changes", async () => {
  const values = new Map<string, unknown>();
  const storage: PluginContext["storage"] = {
    async get(key) { return values.get(key) as Awaited<ReturnType<PluginContext["storage"]["get"]>>; },
    async set(key, value) { values.set(key, value); },
    async remove(key) { values.delete(key); },
  };
  const connection = new FakeConnection();
  const layer = createSessionLayer({
    directory: "/repo", connect: async () => connection, store: createConversationStore(storage, "/repo"),
    askPermission: async () => "allowed", onModels() {},
  });
  const first = layer.run(request("a"), observer(), signal());
  await tick(); connection.prompts[0]!.response.resolve(result); await first;
  await noteConnection(storage, "removed");
  const seen = observer();
  const next = layer.run(request("a"), seen, signal());
  await tick(); connection.prompts[1]!.response.resolve(result); await next;
  expect(seen.states).toEqual(["fresh"]);
  expect(connection.prompts[1]!.input.sessionId).not.toBe(connection.prompts[0]!.input.sessionId);
  await layer.close();
});

test("an account change during page claim does not dispatch or replay the claim", async () => {
  const values = new Map<string, unknown>();
  const entered = deferred<void>();
  const release = deferred<void>();
  const storage: PluginContext["storage"] = {
    async get(key) { return values.get(key) as Awaited<ReturnType<PluginContext["storage"]["get"]>>; },
    async set(key, value) { values.set(key, value); },
    async remove(key) { values.delete(key); },
  };
  const connection = new FakeConnection();
  let modeChecks = 0;
  Object.assign(connection, { selectMode: async () => { modeChecks++; } });
  const layer = createSessionLayer({
    directory: "/repo", connect: async () => connection, store: createConversationStore(storage, "/repo"),
    askPermission: async () => "allowed", onModels() {},
  });
  let claims = 0;
  let restores = 0;
  const turn = layer.run({ ...request("a"), native: { tools: [], emit() {} } }, {
    ...observer(),
    beforePrompt: async () => async () => { restores++; },
    claimPages: async () => { claims++; entered.resolve(); await release.promise; return [{ kind: "text", text: "answer" }]; },
  }, signal()).catch((error: unknown) => error);
  await entered.promise;
  await noteConnection(storage, "removed");
  release.resolve();
  await tick();
  connection.prompts[0]?.response.resolve(result);
  expect(await turn).toBeInstanceOf(Error);
  expect(connection.prompts).toHaveLength(0);
  expect(claims).toBe(1);
  expect(restores).toBe(1);
  expect(modeChecks).toBe(2);
  await layer.close();
});

test("an account change during final mode confirmation prevents dispatch and restores the outbox", async () => {
  const values = new Map<string, unknown>();
  const entered = deferred<void>();
  const release = deferred<void>();
  const storage: PluginContext["storage"] = {
    async get(key) { return values.get(key) as Awaited<ReturnType<PluginContext["storage"]["get"]>>; },
    async set(key, value) { values.set(key, value); },
    async remove(key) { values.delete(key); },
  };
  const connection = new FakeConnection();
  let modeChecks = 0;
  Object.assign(connection, { selectMode: async () => {
    if (++modeChecks === 3) { entered.resolve(); await release.promise; }
  } });
  const layer = createSessionLayer({
    directory: "/repo", connect: async () => connection, store: createConversationStore(storage, "/repo"),
    askPermission: async () => "allowed", onModels() {},
  });
  let restores = 0;
  const turn = layer.run({ ...request("a"), native: { tools: [], emit() {} } }, {
    ...observer(),
    beforePrompt: async () => async () => { restores++; },
    claimPages: async () => [{ kind: "text", text: "answer" }],
  }, signal()).catch((error: unknown) => error);
  await entered.promise;
  await noteConnection(storage, "removed");
  release.resolve();
  await tick();
  connection.prompts[0]?.response.resolve(result);
  expect(await turn).toBeInstanceOf(Error);
  expect(connection.prompts).toHaveLength(0);
  expect(restores).toBe(1);
  await layer.close();
});

test("an unfinished account invalidation during final mode confirmation prevents dispatch", async () => {
  const values = new Map<string, unknown>();
  const modeEntered = deferred<void>();
  const modeRelease = deferred<void>();
  const writeEntered = deferred<void>();
  const writeRelease = deferred<void>();
  const storage: PluginContext["storage"] = {
    async get(key) { return values.get(key) as Awaited<ReturnType<PluginContext["storage"]["get"]>>; },
    async set(key, value) {
      if (key === "conversationGeneration") { writeEntered.resolve(); await writeRelease.promise; }
      values.set(key, value);
    },
    async remove(key) { values.delete(key); },
  };
  const connection = new FakeConnection();
  let checks = 0;
  Object.assign(connection, { selectMode: async () => {
    if (++checks === 3) { modeEntered.resolve(); await modeRelease.promise; }
  } });
  const layer = createSessionLayer({
    directory: "/repo", connect: async () => connection, store: createConversationStore(storage, "/repo"),
    askPermission: async () => "allowed", onModels() {},
  });
  let restores = 0;
  const turn = layer.run({ ...request("a"), native: { tools: [], emit() {} } }, {
    ...observer(), beforePrompt: async () => async () => { restores++; },
    claimPages: async () => [{ kind: "text", text: "answer" }],
  }, signal()).catch((error: unknown) => error);
  await modeEntered.promise;
  const invalidation = noteConnection(storage, "removed");
  await writeEntered.promise;
  modeRelease.resolve();
  await tick();
  connection.prompts[0]?.response.resolve(result);
  expect(await turn).toBeInstanceOf(Error);
  expect(connection.prompts).toHaveLength(0);
  expect(restores).toBe(1);
  writeRelease.resolve();
  await invalidation;
  await layer.close();
});

test("a pending reconnect cannot authorize a turn before its generation is saved", async () => {
  const values = new Map<string, unknown>([["conversationGeneration", "removed:old"]]);
  const entered = deferred<void>();
  const release = deferred<void>();
  const storage: PluginContext["storage"] = {
    async get(key) { return values.get(key) as Awaited<ReturnType<PluginContext["storage"]["get"]>>; },
    async set(key, value) {
      if (key === "conversationGeneration") { entered.resolve(); await release.promise; }
      values.set(key, value);
    },
    async remove(key) { values.delete(key); },
  };
  const connection = new FakeConnection();
  const layer = createSessionLayer({
    directory: "/repo", connect: async () => connection, store: createConversationStore(storage, "/repo"),
    askPermission: async () => "allowed", onModels() {},
  });
  const reconnect = noteConnection(storage, "active");
  await entered.promise;
  expect(await layer.run(request("a"), observer(), signal()).catch((error: unknown) => error)).toBeInstanceOf(Error);
  expect(connection.prompts).toHaveLength(0);
  release.resolve();
  await reconnect;
  await layer.close();
});

test("a pending initial active observation does not block an unbound account", async () => {
  const values = new Map<string, unknown>();
  const entered = deferred<void>();
  const release = deferred<void>();
  let held = false;
  const storage: PluginContext["storage"] = {
    async get(key) {
      if (key === "conversationGeneration" && !held) { held = true; entered.resolve(); await release.promise; }
      return values.get(key) as Awaited<ReturnType<PluginContext["storage"]["get"]>>;
    },
    async set(key, value) { values.set(key, value); },
    async remove(key) { values.delete(key); },
  };
  const connection = new FakeConnection();
  const layer = createSessionLayer({
    directory: "/repo", connect: async () => connection, store: createConversationStore(storage, "/repo"),
    askPermission: async () => "allowed", onModels() {},
  });
  const active = noteConnection(storage, "active");
  await entered.promise;
  const turn = layer.run(request("a"), observer(), signal());
  await tick();
  expect(connection.prompts).toHaveLength(1);
  connection.prompts[0]!.response.resolve(result);
  await turn;
  release.resolve();
  await active;
  await layer.close();
});

test("the final mode confirmation is followed by prompt dispatch without another storage read", async () => {
  const connection = new FakeConnection();
  let modeChecks = 0;
  let confirmed = false;
  let lateRead = false;
  Object.assign(connection, { selectMode: async () => { if (++modeChecks === 3) confirmed = true; } });
  const stored = new Map<string, string>();
  const layer = createSessionLayer({
    directory: "/repo", connect: async () => connection,
    store: {
      get: async (id) => stored.get(id),
      set: async (id, value) => { stored.set(id, value); },
      remove: async (id) => { stored.delete(id); },
      accountGeneration: async () => { if (confirmed) lateRead = true; return undefined; },
    },
    askPermission: async () => "allowed", onModels() {},
  });
  const turn = layer.run({ ...request("a"), native: { tools: [], emit() {} } }, {
    ...observer(), claimPages: async () => [{ kind: "text", text: "answer" }],
  }, signal());
  await tick();
  expect(connection.prompts).toHaveLength(1);
  expect(lateRead).toBe(false);
  connection.prompts[0]!.response.resolve(result);
  await turn;
  await layer.close();
});

test("a turn waits for a retiring session before reopening", async () => {
  const { layer, connections } = setup();
  const first = layer.run(request("a"), observer(), signal());
  await tick(); connections[0]!.prompts[0]!.response.resolve(result); await first;
  const closing = deferred<void>();
  connections[0]!.closeSession = async () => { await closing.promise; };
  const removing = layer.remove("a");
  const next = layer.run(request("a"), observer(), signal());
  await tick();
  expect(connections[0]!.calls).not.toContain("resume acp-1");
  closing.resolve();
  await removing;
  await tick();
  connections.at(-1)!.prompts.at(-1)!.response.resolve(result);
  await next;
  expect(connections.flatMap((connection) => connection.calls)).not.toContain("resume acp-1");
  await layer.close();
});

test("overlapping removals retain the first retirement barrier", async () => {
  const { layer, connections } = setup();
  const first = layer.run(request("a"), observer(), signal());
  await tick(); connections[0]!.prompts[0]!.response.resolve(result); await first;
  const entered = deferred<void>();
  const closing = deferred<void>();
  connections[0]!.closeSession = async () => { entered.resolve(); await closing.promise; };
  const firstRemoval = layer.remove("a");
  await entered.promise;
  const secondRemoval = layer.remove("a");
  const next = layer.run(request("a"), observer(), signal());
  await tick();
  expect(connections[0]!.calls).not.toContain("resume acp-1");
  closing.resolve();
  await Promise.all([firstRemoval, secondRemoval]);
  await tick();
  connections.at(-1)!.prompts.at(-1)!.response.resolve(result);
  await next;
  expect(connections.flatMap((connection) => connection.calls)).not.toContain("resume acp-1");
  await layer.close();
});

test("a failed retirement read can be retried while turns remain blocked", async () => {
  const connection = new FakeConnection();
  const stored = new Map<string, string>();
  const failure = new Error("read failed");
  const entered = deferred<void>();
  const release = deferred<void>();
  let readState: "normal" | "fail" | "wait" = "normal";
  const layer = createSessionLayer({
    directory: "/repo", connect: async () => connection,
    store: {
      get: async (id) => {
        if (readState === "fail") { readState = "normal"; throw failure; }
        if (readState === "wait") { entered.resolve(); await release.promise; readState = "normal"; }
        return stored.get(id);
      },
      set: async (id, value) => { stored.set(id, value); },
      remove: async (id) => { stored.delete(id); },
    },
    askPermission: async () => "allowed", onModels() {},
  });
  const first = layer.run(request("a"), observer(), signal());
  await tick(); connection.prompts[0]!.response.resolve(result); await first;
  readState = "fail";
  expect(await layer.remove("a").catch((error: unknown) => error)).toBe(failure);
  expect(await layer.run(request("a"), observer(), signal()).catch((error: unknown) => error)).toBe(failure);
  readState = "wait";
  const retry = layer.remove("a");
  const retryResult = retry.catch((error: unknown) => error);
  const next = layer.run(request("a"), observer(), signal()).catch((error: unknown) => error);
  expect(await Promise.race([entered.promise.then(() => "entered"), retryResult])).toBe("entered");
  expect(connection.prompts).toHaveLength(1);
  release.resolve();
  expect(await retryResult).toBeUndefined();
  await tick();
  connection.prompts[1]!.response.resolve(result);
  await next;
  expect(connection.calls).not.toContain("resume acp-1");
  await layer.close();
});

test("retrying a failed removal preserves a newer conversation binding", async () => {
  const connection = new FakeConnection();
  const stored = new Map<string, unknown>();
  const failure = new Error("remove failed");
  let failRemoval = true;
  const storage: PluginContext["storage"] = {
    async get(key) { return stored.get(key) as Awaited<ReturnType<PluginContext["storage"]["get"]>>; },
    async set(key, value) { stored.set(key, value); },
    async remove(key) {
      if (failRemoval) { failRemoval = false; throw failure; }
      stored.delete(key);
    },
  };
  const store = createConversationStore(storage, "/repo");
  const layer = createSessionLayer({
    directory: "/repo", connect: async () => connection, store,
    askPermission: async () => "allowed", onModels() {},
  });
  const first = layer.run(request("a"), observer(), signal());
  await tick(); connection.prompts[0]!.response.resolve(result); await first;
  expect(await layer.remove("a").catch((error: unknown) => error)).toBe(failure);
  await store.set("a", "new-owner");
  await layer.remove("a");
  expect(await store.get("a")).toBe("new-owner");
  await layer.close();
});

test("retrying a failed removal deletes the original binding", async () => {
  const connection = new FakeConnection();
  let closes = 0;
  connection.closeSession = async () => {
    if (++closes > 1) throw new AgentFailure("unresponsive", "already closed");
  };
  const stored = new Map<string, string>();
  let failRemoval = true;
  const layer = createSessionLayer({
    directory: "/repo", connect: async () => connection,
    store: {
      get: async (id) => stored.get(id),
      set: async (id, value) => { stored.set(id, value); },
      remove: async (id) => {
        if (failRemoval) { failRemoval = false; throw new Error("remove failed"); }
        stored.delete(id);
      },
    },
    askPermission: async () => "allowed", onModels() {},
  });
  const first = layer.run(request("a"), observer(), signal());
  await tick(); connection.prompts[0]!.response.resolve(result); await first;
  await expect(layer.remove("a")).rejects.toThrow("remove failed");
  await layer.remove("a");
  expect(stored.has("a")).toBe(false);
  expect(closes).toBe(1);
  await layer.close();
});

test("retirement does not delete a newer binding written while close is pending", async () => {
  const values = new Map<string, unknown>();
  const storage: PluginContext["storage"] = {
    async get(key) { return values.get(key) as Awaited<ReturnType<PluginContext["storage"]["get"]>>; },
    async set(key, value) { values.set(key, value); },
    async remove(key) { values.delete(key); },
  };
  const store = createConversationStore(storage, "/repo");
  const connection = new FakeConnection();
  const layer = createSessionLayer({
    directory: "/repo", connect: async () => connection, store,
    askPermission: async () => "allowed", onModels() {},
  });
  const first = layer.run(request("a"), observer(), signal());
  await tick(); connection.prompts[0]!.response.resolve(result); await first;
  const entered = deferred<void>();
  const closing = deferred<void>();
  connection.closeSession = async () => { entered.resolve(); await closing.promise; };
  const removing = layer.remove("a");
  await entered.promise;
  await store.set("a", "new-owner");
  closing.resolve();
  await removing;
  expect(await store.get("a")).toBe("new-owner");
  await layer.close();
});

test("moving A to B and back while A closes opens a new A conversation", async () => {
  const values = new Map<string, unknown>();
  const storage: PluginContext["storage"] = {
    async get(key) { return values.get(key) as Awaited<ReturnType<PluginContext["storage"]["get"]>>; },
    async set(key, value) { values.set(key, value); },
    async remove(key) { values.delete(key); },
  };
  const a = createConversationStore(storage, "/a");
  const b = createConversationStore(storage, "/b");
  const connection = new FakeConnection();
  const layer = createSessionLayer({
    directory: "/a", connect: async () => connection, store: a,
    askPermission: async () => "allowed", onModels() {},
  });
  const first = layer.run(request("chat"), observer(), signal());
  await tick(); connection.prompts[0]!.response.resolve(result); await first;
  const entered = deferred<void>();
  const closing = deferred<void>();
  connection.closeSession = async () => { entered.resolve(); await closing.promise; };
  const removal = layer.remove("chat");
  await entered.promise;
  await b.set("chat", "b-session");
  const seen = observer();
  const next = layer.run(request("chat"), seen, signal());
  await tick();
  expect(connection.prompts).toHaveLength(1);
  closing.resolve();
  await removal;
  await tick();
  connection.prompts[1]!.response.resolve(result);
  await next;
  expect(seen.states).toEqual(["fresh"]);
  expect(connection.calls).not.toContain("resume acp-1");
  expect(connection.calls).not.toContain("resume b-session");
  await layer.close();
});

test("removal during the last resume revision read cannot restore the binding", async () => {
  const connection = new FakeConnection();
  const revision = deferred<void>();
  const entered = deferred<void>();
  let stored: string | undefined = "saved";
  let reads = 0;
  let writes = 0;
  const layer = createSessionLayer({
    directory: "/repo",
    connect: async () => connection,
    store: {
      get: async () => {
        if (++reads === 5) { entered.resolve(); await revision.promise; }
        return "saved";
      },
      set: async (_id, value) => { writes++; stored = value; },
      remove: async () => { stored = undefined; },
    },
    askPermission: async () => "allowed", onModels() {},
  });
  const turn = layer.run(request("a"), observer(), signal()).catch((error: unknown) => error);
  await entered.promise;
  await layer.remove("a");
  revision.resolve();
  await tick();
  expect(await turn).toMatchObject({ name: "AbortError" });
  expect(writes).toBe(0);
  expect(stored).toBeUndefined();
  await layer.close();
});

test("a new opening cannot overwrite a binding created while it was in flight", async () => {
  const { layer, connections, stored } = setup();
  await layer.listModels();
  const opening = deferred<AgentSession>();
  connections[0]!.newSession = () => opening.promise;
  const turn = layer.run(request("a"), observer(), signal()).catch((error: unknown) => error);
  await tick();
  stored.set("a", "new-owner");
  opening.resolve({ sessionId: "late", models, currentModel: "model" });
  await tick();
  connections[0]!.prompts[0]?.response.resolve(result);
  expect(await turn).toMatchObject({ name: "AbortError" });
  expect(stored.get("a")).toBe("new-owner");
  expect(connections[0]!.prompts).toHaveLength(0);
  await layer.close();
});

test("moving a session from A to B and back does not reuse A's cached conversation", async () => {
  const values = new Map<string, unknown>();
  const storage: PluginContext["storage"] = {
    async get(key) { return values.get(key) as Awaited<ReturnType<PluginContext["storage"]["get"]>>; },
    async set(key, value) { values.set(key, value); },
    async remove(key) { values.delete(key); },
  };
  const a = new FakeConnection();
  const b = new FakeConnection();
  b.nextId = 10;
  const makeLayer = (directory: string, connection: FakeConnection) => createSessionLayer({
    directory, connect: async () => connection, store: createConversationStore(storage, directory),
    askPermission: async () => "allowed", onModels() {},
  });
  const layerA = makeLayer("/a", a);
  const layerB = makeLayer("/b", b);
  for (const [layer, connection] of [[layerA, a], [layerB, b], [layerA, a]] as const) {
    const turn = layer.run(request("chat"), observer(), signal());
    await tick();
    connection.prompts.at(-1)!.response.resolve(result);
    await turn;
  }
  expect(a.prompts.map((prompt) => prompt.input.sessionId)).toEqual(["acp-1", "acp-2"]);
  expect(b.prompts[0]!.input.sessionId).toBe("acp-11");
  expect(a.calls).not.toContain("resume acp-11");
  await layerA.close();
  await layerB.close();
});

test("a delayed opening cannot overwrite a binding moved to another directory", async () => {
  const values = new Map<string, unknown>();
  const storage: PluginContext["storage"] = {
    async get(key) { return values.get(key) as Awaited<ReturnType<PluginContext["storage"]["get"]>>; },
    async set(key, value) { values.set(key, value); },
    async remove(key) { values.delete(key); },
  };
  const storeA = createConversationStore(storage, "/a");
  const storeB = createConversationStore(storage, "/b");
  const connection = new FakeConnection();
  const opening = deferred<AgentSession>();
  connection.newSession = () => opening.promise;
  const layer = createSessionLayer({
    directory: "/a", connect: async () => connection, store: storeA,
    askPermission: async () => "allowed", onModels() {},
  });
  const turn = layer.run(request("chat"), observer(), signal()).catch((error: unknown) => error);
  await tick();
  await storeB.set("chat", "b-session");
  opening.resolve({ sessionId: "late", models, currentModel: "model" });
  await tick();
  connection.prompts[0]?.response.resolve(result);
  expect(await turn).toMatchObject({ name: "AbortError" });
  expect(await storeB.get("chat")).toBe("b-session");
  expect(connection.prompts).toHaveLength(0);
  await layer.close();
});

test("reconnects and resumes after the connection closes", async () => {
  const { layer, connections } = setup();
  const first = layer.run(request("a"), observer(), signal());
  await tick(); connections[0]!.prompts[0]!.response.resolve(result); await first;
  connections[0]!.exit.resolve(); await tick();
  const nextObserver = observer();
  const next = layer.run(request("a"), nextObserver, signal());
  await tick(); connections[1]!.prompts[0]!.response.resolve(result); await next;
  expect(nextObserver.states).toEqual(["resumed"]);
  expect(connections[1]!.calls[0]).toBe("resume acp-1");
  expect(connections[0]!.calls).toContain("exit");
});

test("routes permissions only to the active turn", async () => {
  const { layer, connections, permit, checks, setAsk } = setup();
  const turn = layer.run(request("a"), observer(), signal());
  await tick();
  expect(await permit(permission("unknown"))).toEqual({ outcome: { outcome: "cancelled" } });
  expect(await permit(permission("acp-1"))).toEqual({ outcome: { outcome: "selected", optionId: "allow" } });
  setAsk(async () => "denied");
  expect(await permit(permission("acp-1"))).toEqual({ outcome: { outcome: "selected", optionId: "reject" } });
  expect(checks[0]).toEqual({ sessionID: "a", agent: "build", request: permission("acp-1") });
  connections[0]!.prompts[0]!.response.resolve(result); await turn;
  expect(await permit(permission("acp-1"))).toEqual({ outcome: { outcome: "cancelled" } });
});

function relayPermission(sessionId: string, server: string): RequestPermissionRequest {
  const input = { Arguments: {}, ServerName: server, ToolName: "example" };
  const toolCall = { toolCallId: "relay", name: "call_mcp_tool", kind: "execute" as const, title: "MCP Tool example", rawInput: input };
  return {
    sessionId,
    toolCall,
    options: [{ kind: "allow_once", optionId: "allow", name: "Allow" }, { kind: "reject_once", optionId: "reject", name: "Reject" }],
  };
}

test.each([1000, 1])("a live MCP directory respects the remaining context budget of %i", async (remaining) => {
  const { layer, connections } = setup();
  await layer.listModels();
  const connection = connections[0]!;
  Object.assign(connection, { supportsHttp: true, supportsEmbeddedContext: true });
  const continuity = { marker: "turn", prepare: async () => ({
    history: undefined, partial: false, remaining, recordSteer: async () => {}, reserve: async () => async () => {},
  }) };
  const turn = layer.run({ ...request("a"), continuity, native: {
    tools: [{ type: "function", name: "docs_lookup", inputSchema: { type: "object" } }],
    guidance: { servers: [{ name: "docs", instructions: "server prose", tools: ["docs_lookup"] }] },
    emit() {},
  } }, observer(), signal());
  try {
    await tick();
    const prompt = connection.prompts[0]!;
    expect(prompt.input.toolDirectory).toBe(remaining === 1 ? undefined : '{"directTools":["docs_lookup"]}');
    prompt.response.resolve(result);
    await turn;
  } finally {
    void turn.catch(() => {});
    await layer.close();
  }
});

test("an advertised relay selects allow once without planning or executing a tool", async () => {
  const { layer, connections, permit, checks } = setup();
  await layer.listModels();
  const connection = connections[0]!;
  Object.assign(connection, { supportsHttp: true });
  const emitted: unknown[] = [];
  const turn = layer.run({ ...request("a"), native: {
    tools: [{ type: "function", name: "example", inputSchema: { type: "object" } }],
    emit: (part) => { emitted.push(part); },
  } }, observer(), signal());
  try {
    await tick();
    expect(await permit(relayPermission("acp-2", connection.server!.name))).toEqual({ outcome: { outcome: "selected", optionId: "allow" } });
    expect(checks).toEqual([]);
    expect(emitted).toEqual([]);
    connection.prompts[0]!.response.resolve(result);
    await turn;
  } finally {
    void turn.catch(() => {});
    await layer.close();
  }
});

test("invalid relays are cancelled without reaching permission planning", async () => {
  const { layer, connections, permit, checks, warnings } = setup();
  await layer.listModels();
  const connection = connections[0]!;
  Object.assign(connection, { supportsHttp: true });
  const emitted: unknown[] = [];
  const turn = layer.run({ ...request("a"), native: {
    tools: [{ type: "function", name: "example", inputSchema: { type: "object" } }],
    emit: (part) => { emitted.push(part); },
  } }, observer(), signal());
  try {
    await tick();
    const valid = relayPermission("acp-2", connection.server!.name);
    const raw = valid.toolCall.rawInput as Record<string, unknown>;
    const invalid: RequestPermissionRequest[] = [
      { ...valid, options: [{ kind: "allow_always", optionId: "persistent", name: "Always" }] },
      { ...valid, toolCall: { toolCallId: "other", kind: "other", rawInput: { ServerName: "foreign" } } },
      { ...valid, toolCall: { toolCallId: "other", kind: "execute", rawInput: { ToolName: "example" } } },
      { ...valid, toolCall: { ...valid.toolCall, rawInput: { ...raw, ServerName: "foreign" } } },
      { ...valid, toolCall: { ...valid.toolCall, kind: "read" } },
      { ...valid, toolCall: { ...valid.toolCall, rawInput: { ServerName: raw.ServerName } } },
      { ...valid, toolCall: { ...valid.toolCall, rawInput: { ...raw, Arguments: null } } },
      { ...valid, toolCall: { ...valid.toolCall, rawInput: { ...raw, CommandLine: "echo unexpected" } } },
      { ...valid, toolCall: { ...valid.toolCall, locations: [{ path: "/outside" }] } },
      { ...valid, toolCall: { ...valid.toolCall, rawInput: { ...raw, ToolName: "unadvertised" } } },
      { ...valid, options: [...valid.options, { kind: "allow_once", optionId: "other", name: "Allow again" }] },
      { ...valid, options: [...valid.options, { kind: "reject_once", optionId: "allow", name: "Duplicate" }] },
      { ...valid, toolCall: { ...valid.toolCall, rawInput: { ToolName: "example" } } },
    ];
    for (const value of invalid) expect(await permit(value)).toEqual({ outcome: { outcome: "cancelled" } });
    expect(warnings).toHaveLength(invalid.length);
    expect(new Set(warnings).size).toBe(1);
    expect(warnings[0]).not.toContain(connection.server!.name);
    expect(checks).toEqual([]);
    expect(emitted).toEqual([]);
    expect(await permit(permission("acp-2"))).toEqual({ outcome: { outcome: "selected", optionId: "allow" } });
    expect(checks).toHaveLength(1);
    connection.prompts[0]!.response.resolve(result);
    await turn;
  } finally {
    void turn.catch(() => {});
    await layer.close();
  }
});

test("a relay is cancelled when the connection did not advertise HTTP", async () => {
  const { layer, connections, permit, checks } = setup();
  await layer.listModels();
  const connection = connections[0]!;
  Object.assign(connection, { supportsHttp: false });
  const turn = layer.run({ ...request("a"), native: {
    tools: [{ type: "function", name: "example", inputSchema: { type: "object" } }], emit() {},
  } }, observer(), signal());
  try {
    await tick();
    expect(await permit(relayPermission("acp-2", connection.server?.name ?? "unadvertised"))).toEqual({ outcome: { outcome: "cancelled" } });
    expect(checks).toEqual([]);
    connection.prompts[0]!.response.resolve(result);
    await turn;
  } finally {
    void turn.catch(() => {});
    await layer.close();
  }
});

test("a subsequent turn without rebind refuses the previous relay", async () => {
  const { layer, connections, permit, checks } = setup();
  await layer.listModels();
  const connection = connections[0]!;
  Object.assign(connection, { supportsHttp: true, supportsEmbeddedContext: true });
  const continuity = { marker: "turn", prepare: async () => ({
    history: undefined, partial: false, remaining: 1000, recordSteer: async () => {}, reserve: async () => async () => {},
  }) };
  const input: TurnRequest = { ...request("a"), continuity, native: {
    tools: [{ type: "function", name: "example", inputSchema: { type: "object" } }],
    guidance: { servers: [{ name: "docs", instructions: "private", tools: ["example"] }] }, emit() {},
  } };
  const first = layer.run(input, observer(), signal());
  let next: Promise<TurnResult> | undefined;
  try {
    await tick();
    expect(connection.prompts[0]!.input.toolDirectory).toBe('{"directTools":["example"]}');
    const relay = relayPermission("acp-2", connection.server!.name);
    connection.prompts[0]!.response.resolve(result);
    await first;
    next = layer.run(input, observer(), signal());
    await tick();
    expect(connection.prompts[1]!.input.toolDirectory).toBeUndefined();
    expect(await permit(relay)).toEqual({ outcome: { outcome: "cancelled" } });
    expect(checks).toEqual([]);
    connection.prompts[1]!.response.resolve(result);
    await next;
  } finally {
    void first.catch(() => {});
    void next?.catch(() => {});
    await layer.close();
  }
});

test("a correction prompt cannot reuse the previous relay binding", async () => {
  const { layer, connections, permit, checks, setAsk } = setup();
  await layer.listModels();
  const connection = connections[0]!;
  Object.assign(connection, { supportsHttp: true, supportsEmbeddedContext: true });
  const continuity = { marker: "turn", prepare: async () => ({
    history: undefined, partial: false, remaining: 1000, recordSteer: async () => {}, reserve: async () => async () => {},
  }) };
  const turn = layer.run({ ...request("a"), continuity, native: {
    tools: [{ type: "function", name: "example", inputSchema: { type: "object" } }],
    guidance: { servers: [{ name: "docs", instructions: "private", tools: ["example"] }] }, emit() {},
  } }, observer(), signal());
  try {
    await tick();
    expect(connection.prompts[0]!.input.toolDirectory).toBe('{"directTools":["example"]}');
    const relay = relayPermission("acp-2", connection.server!.name);
    setAsk(async () => ({ feedback: "correct this" }));
    expect(await permit(permission("acp-2"))).toEqual({ outcome: { outcome: "selected", optionId: "reject" } });
    connection.prompts[0]!.response.resolve(result);
    await tick();
    expect(connection.prompts[1]!.input.parts).toEqual([{ kind: "text", text: "correct this" }]);
    expect(connection.prompts[1]!.input.toolDirectory).toBeUndefined();
    expect(await permit(relay)).toEqual({ outcome: { outcome: "cancelled" } });
    expect(checks).toHaveLength(1);
    connection.prompts[1]!.response.resolve(result);
    await turn;
  } finally {
    void turn.catch(() => {});
    await layer.close();
  }
});

test("stopping a turn immediately refuses its relay", async () => {
  const { layer, connections, permit, checks } = setup();
  await layer.listModels();
  const connection = connections[0]!;
  Object.assign(connection, { supportsHttp: true });
  const controller = new AbortController();
  const turn = layer.run({ ...request("a"), native: {
    tools: [{ type: "function", name: "example", inputSchema: { type: "object" } }], emit() {},
  } }, observer(), controller.signal).catch((error: unknown) => error);
  try {
    await tick();
    const relay = relayPermission("acp-2", connection.server!.name);
    controller.abort();
    expect(await permit(relay)).toEqual({ outcome: { outcome: "cancelled" } });
    expect(checks).toEqual([]);
    connection.prompts[0]!.response.resolve(result);
    expect(await turn).toMatchObject({ name: "AbortError" });
  } finally {
    await layer.close();
  }
});

test("a mode change during delivery is checked again before submitting", async () => {
  const { layer, connections } = setup();
  await layer.listModels();
  let changed = false;
  let restored = false;
  Object.assign(connections[0]!, { selectMode: async () => {
    if (changed) throw new Error("mode changed");
  } });
  try {
    await expect(layer.run({ ...request("a"), native: { tools: [], emit() {} } }, {
      ...observer(), beforePrompt: async () => {
        changed = true;
        return async () => { restored = true; };
      },
    }, signal())).rejects.toThrow("mode changed");
    expect(connections[0]!.prompts).toHaveLength(0);
    expect(restored).toBe(true);
  } finally {
    await layer.close();
  }
});

test("plan and build turns use the same conversation and select each requested mode", async () => {
  const { layer, connections } = setup();
  await layer.listModels();
  const connection = connections[0]!;
  const selections: Array<{ id: string; agent: string }> = [];
  Object.assign(connection, {
    advertisedMode: () => true,
    selectMode: async (id: string, agent: string) => { selections.push({ id, agent }); },
  });
  for (const agent of ["plan", "build"]) {
    const turn = layer.run({ ...request("chat"), agent, native: { tools: [], emit() {} } }, observer(), signal());
    await tick();
    connection.prompts.at(-1)!.response.resolve(result);
    await turn;
  }
  expect(connection.prompts.map((prompt) => prompt.input.sessionId)).toEqual(["acp-2", "acp-2"]);
  expect(selections.map((selection) => selection.agent)).toEqual(["plan", "plan", "build", "build"]);
  await layer.close();
});

test("an empty conversation still needs its plan when preparation failed before dispatch", async () => {
  const { layer, connections } = setup();
  await layer.listModels();
  const connection = connections[0]!;
  Object.assign(connection, { supportsEmbeddedContext: true, canRebind: true });
  const input = { ...request("a"), previousPlan: "plan", native: { tools: [], emit() {} } };
  await expect(layer.run(input, { ...observer(), beforePrompt: async () => { throw new Error("unsent"); } }, signal())).rejects.toThrow("unsent");
  const running = layer.run(input, observer(), signal());
  await tick();
  expect(connection.prompts[0]?.input.previousPlan).toBe("plan");
  connection.prompts[0]!.response.resolve(result);
  await running;
  await layer.close();
});

test("a mode change during a page claim stops dispatch and restores unsent ordinary input", async () => {
  const { layer, connections } = setup();
  await layer.listModels();
  const connection = connections[0]!;
  let claimed = false;
  let restored = false;
  Object.assign(connection, { selectMode: async () => { if (claimed) throw new Error("selector changed"); } });
  const turn = layer.run({ ...request("a"), native: { tools: [], emit() {} } }, {
    ...observer(),
    beforePrompt: async () => async () => { restored = true; },
    claimPages: async () => { claimed = true; return [{ kind: "text", text: "answer" }]; },
  }, signal());
  await expect(turn).rejects.toThrow("page answer was not sent");
  expect(restored).toBe(true);
  expect(connection.prompts).toHaveLength(0);
  await layer.close();
});

test("page claim runs once between mode checks before the first prompt", async () => {
  const { layer, connections } = setup();
  await layer.listModels();
  const connection = connections[0]!;
  const events: string[] = [];
  Object.assign(connection, { selectMode: async () => { events.push("mode"); } });
  const originalPrompt = connection.prompt.bind(connection);
  connection.prompt = (input) => { events.push("prompt"); return originalPrompt(input); };
  const running = layer.run({ ...request("a"), native: { tools: [], emit() {} } }, {
    ...observer(),
    beforePrompt: async () => { events.push("outbox"); },
    claimPages: async () => { events.push("claim"); return [{ kind: "text", text: "answer" }]; },
  }, signal());
  await tick();
  expect(events).toEqual(["mode", "outbox", "mode", "claim", "mode", "prompt"]);
  expect(connection.prompts[0]?.input.parts).toEqual([{ kind: "text", text: "answer" }]);
  connection.prompts[0]!.response.resolve(result);
  await running;
  await layer.close();
});

test("a rebind timeout cannot erase the selector requirement on a replacement connection", async () => {
  const { layer, connections } = setup();
  await layer.listModels();
  const first = connections[0]!;
  Object.assign(first, { canRebind: true, advertisedMode: () => true, selectMode: async () => {} });
  const input = { ...request("a"), native: { tools: [], emit() {} } };
  const started = deferred<void>();
  try {
    const turn = layer.run(input, { ...observer(), beforePrompt: async () => { started.resolve(); } }, signal());
    await started.promise;
    await tick();
    first.prompts[0]!.response.resolve(result);
    await turn;
    first.closeSession = async () => { throw new AgentFailure("unresponsive", "timeout"); };
    await expect(layer.run(input, observer(), signal())).rejects.toThrow("timeout");
    await layer.listModels();
    const replacement = connections[1]!;
    Object.assign(replacement, { advertisedMode: () => false, selectMode: async () => {} });
    const reply = layer.run(input, { ...observer(), beforePrompt: async () => { throw new Error("unexpected handover"); } }, signal());
    await expect(reply).rejects.toThrow("mode selector");
    expect(replacement.calls).toContain("resume acp-2");
    expect(replacement.prompts).toHaveLength(0);
  } finally {
    await layer.close();
  }
});

test("a native turn renews its endpoint and never sends the next prompt if rebinding fails", async () => {
  const { layer, connections } = setup();
  const input = { ...request("a"), native: { tools: [], emit() {} } };
  const start = async () => {
    const ready = deferred<void>();
    const turn = layer.run(input, { ...observer(), beforePrompt: async () => { ready.resolve(); } }, signal());
    await ready.promise;
    await tick();
    const connection = connections[0]!;
    connection.prompts.at(-1)!.response.resolve(result);
    await turn;
    return connection.server!;
  };
  try {
    const first = await start();
    const connection = connections[0]!;
    Object.assign(connection, { canRebind: true });
    const second = await start();
    expect(second.name).not.toBe(first.name);
    expect(connection.calls).toContain("resume acp-1");
    connection.resumeFails = true;
    await expect(layer.run(input, observer(), signal())).rejects.toThrow("resume");
    expect(connection.prompts).toHaveLength(2);
  } finally {
    await layer.close();
  }
});

test("a rebound relay advertises only the new turn's MCP identifiers", async () => {
  const { layer, connections } = setup();
  await layer.listModels();
  const connection = connections[0]!;
  Object.assign(connection, { supportsHttp: true, supportsEmbeddedContext: true, canRebind: true });
  const continuity = { marker: "turn", prepare: async () => ({
    history: undefined, partial: false, remaining: 1000, recordSteer: async () => {}, reserve: async () => async () => {},
  }) };
  const input = (name: string): TurnRequest => ({ ...request("a"), continuity, native: {
    tools: [{ type: "function", name, inputSchema: { type: "object" } }],
    guidance: { servers: [{ name: "docs", instructions: "private", tools: [name] }] }, emit() {},
  } });
  const first = layer.run(input("old_lookup"), observer(), signal());
  let second: Promise<TurnResult> | undefined;
  try {
    await tick();
    expect(connection.prompts[0]!.input.toolDirectory).toBe('{"directTools":["old_lookup"]}');
    const oldServer = connection.server!.name;
    connection.prompts[0]!.response.resolve(result);
    await first;
    second = layer.run(input("new_lookup"), observer(), signal());
    await tick();
    expect(connection.server!.name).not.toBe(oldServer);
    expect(connection.calls).toContain("resume acp-2");
    expect(connection.prompts[1]!.input.toolDirectory).toBe('{"directTools":["new_lookup"]}');
    connection.prompts[1]!.response.resolve(result);
    await second;
  } finally {
    void first.catch(() => {});
    void second?.catch(() => {});
    await layer.close();
  }
});

test("a correction cannot inherit an outstanding native permission or admit a late request", async () => {
  const { layer, connections, permit, setAsk } = setup();
  const started = deferred<AbortSignal>();
  const prompting = deferred<void>();
  const turn = layer.run({ ...request("a"), native: {
    tools: [{ type: "function", name: "example", inputSchema: { type: "object" } }],
    emit(part) { started.resolve(Object.getOwnPropertyDescriptor(part, Symbol.for("@opencode/plugin/tool-withdrawal"))?.value); },
  } }, { ...observer(), beforePrompt: async () => { prompting.resolve(); } }, signal());
  try {
    await prompting.promise;
    await tick();
    const connection = connections[0]!;
    const server = connection.server!;
    const call = () => fetch(server.url, {
      method: "POST", headers: { authorization: server.headers[0]!.value },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "example" } }),
      signal: AbortSignal.timeout(2000),
    }).then(response => response.json()).catch(() => undefined);
    const pending = call();
    const withdrawal = await started.promise;
    setAsk(async () => ({ feedback: "correct this" }));
    await permit(permission("acp-1"));
    connection.prompts[0]!.response.resolve(result);
    await tick();
    expect(connection.prompts[1]!.input.parts).toEqual([{ kind: "text", text: "correct this" }]);
    expect(withdrawal.aborted).toBe(true);
    await pending;
    expect(await call()).toHaveProperty("error");
    connection.prompts[1]!.response.resolve(result);
    await turn;
  } finally {
    void turn.catch(() => {});
    await layer.close();
  }
});

test("feedback prompts preserve the turn, deduplicate and aggregate results", async () => {
  const { layer, connections, permit, setAsk } = setup();
  const seen = observer();
  let before = 0;
  const turn = layer.run(request("a"), { ...seen, beforePrompt: async () => { before++; } }, signal());
  await tick();
  const connection = connections[0]!;
  setAsk(async () => ({ feedback: "first\nline" }));
  for (let i = 0; i < 2; i++) expect(await permit(permission("acp-1"))).toEqual({ outcome: { outcome: "selected", optionId: "reject" } });
  setAsk(async () => ({ feedback: "second" }));
  await permit(permission("acp-1"));
  connection.prompts[0]!.response.resolve({ stopReason: "end_turn", usage: { output: 2, thought: 3 }, contextTokens: 10, contextWindow: 100 });
  await tick();
  expect(connection.prompts[1]!.input.parts).toEqual([{ kind: "text", text: "first\nline\n\nsecond" }]);
  connection.prompts[1]!.input.onUpdate({ kind: "message", text: "update" });
  setAsk(async () => ({ feedback: "third" }));
  expect(await permit(permission("acp-1"))).toEqual({ outcome: { outcome: "selected", optionId: "reject" } });
  connection.prompts[1]!.response.resolve({ stopReason: "end_turn", usage: undefined, contextTokens: 20 });
  await tick();
  expect(connection.prompts[2]!.input.parts).toEqual([{ kind: "text", text: "third" }]);
  connection.prompts[2]!.response.resolve({ stopReason: "max_tokens", usage: { output: 4, thought: 5 }, contextTokens: 30 });
  expect(await turn).toEqual({ stopReason: "max_tokens", usage: { output: 6, thought: 8 }, contextTokens: 30, contextWindow: 100 });
  expect(before).toBe(1);
  expect(seen.updates).toEqual([{ kind: "message", text: "update" }]);
});

test("permission correction prompts do not register steering after the first prompt unregisters", async () => {
  const { layer, connections, permit, setAsk } = setup();
  const continuity = { marker: "turn", prepare: async () => ({
    history: undefined, partial: false, remaining: 100, recordSteer: async () => {},
    reserve: async () => async () => {},
  }) };
  let registrations = 0;
  let unregistrations = 0;
  const turn = layer.run({ ...request("a"), continuity }, {
    ...observer(), onSteer: () => { registrations++; return () => { unregistrations++; }; },
  }, signal());
  await tick();
  const prompts = connections[0]!.prompts;
  const unregister = prompts[0]!.input.onSteer!(() => true);
  unregister();
  setAsk(async () => ({ feedback: "correct this" }));
  await permit(permission("acp-1"));
  prompts[0]!.response.resolve(result);
  await tick();
  expect(prompts[1]!.input.onSteer).toBeUndefined();
  prompts[1]!.response.resolve(result);
  await turn;
  expect(registrations).toBe(1);
  expect(unregistrations).toBe(1);
  await layer.close();
});

test("failed feedback prompt fails without retry", async () => {
  const { layer, connections, permit, setAsk } = setup();
  setAsk(async () => ({ feedback: "feedback" }));
  const turn = layer.run(request("a"), observer(), signal());
  const failure = new Error("feedback failed");
  const caught = turn.catch((error: unknown) => error);
  await tick();
  await permit(permission("acp-1"));
  connections[0]!.prompts[0]!.response.resolve(result);
  await tick();
  connections[0]!.prompts[1]!.response.reject(failure);
  expect(await caught).toBe(failure);
  expect(connections[0]!.prompts).toHaveLength(2);
});

test("feedback is dropped when the first prompt fails, is cancelled, or is stopped", async () => {
  for (const mode of ["failure", "cancelled", "abort", "abandoned"] as const) {
    const { layer, connections, permit, setAsk } = setup({ cancelDeadlineMs: 5 });
    setAsk(async () => ({ feedback: "feedback" }));
    const controller = new AbortController();
    const turn = layer.run(request("a"), observer(), controller.signal);
    const caught = turn.catch((error: unknown) => error);
    await tick();
    await permit(permission("acp-1"));
    const prompt = connections[0]!.prompts[0]!;
    if (mode === "failure") prompt.response.reject(new Error("failed"));
    if (mode === "cancelled") prompt.response.resolve({ ...result, stopReason: "cancelled" });
    if (mode === "abort" || mode === "abandoned") {
      controller.abort();
      if (mode === "abort") prompt.response.resolve(result);
    }
    const outcome = await caught;
    if (mode === "cancelled") expect(outcome).toMatchObject({ stopReason: "cancelled" });
    else expect(outcome).toBeInstanceOf(Error);
    expect(connections[0]!.prompts).toHaveLength(1);
    if (mode === "abandoned") prompt.response.resolve(result);
  }
});

test("stopping a feedback prompt drops newly queued feedback", async () => {
  const { layer, connections, permit, setAsk } = setup();
  setAsk(async () => ({ feedback: "feedback" }));
  const controller = new AbortController();
  const turn = layer.run(request("a"), observer(), controller.signal);
  const caught = turn.catch((error: unknown) => error);
  await tick();
  await permit(permission("acp-1"));
  connections[0]!.prompts[0]!.response.resolve(result);
  await tick();
  await permit(permission("acp-1"));
  controller.abort();
  expect(connections[0]!.prompts[1]!.input.signal.aborted).toBe(true);
  connections[0]!.prompts[1]!.response.resolve(result);
  expect(await caught).toMatchObject({ name: "AbortError" });
  expect(connections[0]!.prompts).toHaveLength(2);
});

test("permission rejection cancels the prompt and preserves the original error", async () => {
  const { layer, connections, permit, setAsk } = setup();
  const error = new Error("permission");
  setAsk(async () => { throw error; });
  const turn = layer.run(request("a"), observer(), signal());
  const rejected = turn.catch((reason: unknown) => reason);
  await tick();
  expect(await permit(permission("acp-1"))).toEqual({ outcome: { outcome: "cancelled" } });
  expect(connections[0]!.prompts[0]!.input.signal.aborted).toBe(true);
  connections[0]!.prompts[0]!.response.resolve(result);
  expect(await rejected).toBe(error);
});

test("aborting a pending permission cancels immediately and ignores late approval", async () => {
  const { layer, connections, permit, setAsk } = setup();
  const pending = deferred<PermissionOutcome>();
  setAsk(() => pending.promise);
  const controller = new AbortController();
  const turn = layer.run(request("a"), observer(), controller.signal);
  const rejected = turn.catch((error: unknown) => error);
  await tick();
  const answer = permit(permission("acp-1"));
  controller.abort();
  expect(await answer).toEqual({ outcome: { outcome: "cancelled" } });
  pending.resolve("allowed");
  connections[0]!.prompts[0]!.response.resolve(result);
  expect(await rejected).toMatchObject({ name: "AbortError" });
});

test("abandonment drops the stored conversation and blocks late updates", async () => {
  const { layer, connections, stored } = setup();
  const controller = new AbortController();
  const firstObserver = observer(); const nextObserver = observer();
  const first = layer.run(request("a"), firstObserver, controller.signal);
  const rejected = first.catch((error: unknown) => error);
  await tick(); controller.abort(); expect(await rejected).toMatchObject({ name: "AbortError" });
  expect(stored.has("a")).toBe(false);
  const next = layer.run(request("a"), nextObserver, signal());
  await tick();
  connections[0]!.prompts[0]!.input.onUpdate({ kind: "message", text: "late" });
  expect(firstObserver.updates).toEqual([]);
  expect(nextObserver.updates).toEqual([]);
  expect(nextObserver.states).toEqual(["fresh"]);
  connections[0]!.prompts[1]!.response.resolve(result); await next;
  expect(connections[0]!.calls).toContain("close acp-1");
});

test("listModels uses a throwaway conversation and remove deletes persisted state", async () => {
  const { layer, connections, stored, reported } = setup();
  expect(await layer.listModels()).toEqual(models);
  expect(connections[0]!.calls).toEqual(["new acp-1", "close acp-1"]);
  expect(reported).toEqual([models]);
  stored.set("saved", "old");
  await layer.remove("saved");
  expect(stored.has("saved")).toBe(false);
  expect(connections[0]!.calls).toHaveLength(2);
});

test("already aborted queued turns do not prompt", async () => {
  const { layer, connections } = setup();
  const first = layer.run(request("a"), observer(), signal());
  const controller = new AbortController();
  const second = layer.run(request("a"), observer(), controller.signal);
  const rejected = second.catch((error: unknown) => error);
  controller.abort(); await tick();
  connections[0]!.prompts[0]!.response.resolve(result);
  await first; expect(await rejected).toMatchObject({ name: "AbortError" });
  expect(connections[0]!.prompts).toHaveLength(1);
});

test("connect failure is shared by waiting sessions and the next call retries", async () => {
  const failure = new Error("connection");
  const pending = deferred<AgentConnection>();
  const connection = new FakeConnection();
  let count = 0;
  const layer = createSessionLayer({
    directory: "/repo",
    connect: () => { count++; return count === 1 ? pending.promise : Promise.resolve(connection); },
    store: { get: async () => undefined, set: async () => {}, remove: async () => {} },
    askPermission: async () => "allowed",
    onModels: () => {},
  });
  const first = layer.run(request("a"), observer(), signal()).catch((error: unknown) => error);
  const second = layer.run(request("b"), observer(), signal()).catch((error: unknown) => error);
  await tick();
  expect(count).toBe(1);
  pending.reject(failure);
  expect(await first).toBe(failure);
  expect(await second).toBe(failure);
  const next = layer.run(request("a"), observer(), signal());
  await tick(); connection.prompts[0]!.response.resolve(result); await next;
  expect(count).toBe(2);
});

test("prompt updates reach the active observer and an aborted prompt can settle without abandonment", async () => {
  const { layer, connections, stored } = setup();
  const controller = new AbortController();
  const firstObserver = observer();
  const first = layer.run(request("a"), firstObserver, controller.signal);
  const rejected = first.catch((error: unknown) => error);
  await tick();
  const prompt = connections[0]!.prompts[0]!;
  prompt.input.onUpdate({ kind: "message", text: "hello" });
  controller.abort();
  prompt.response.resolve(result);
  expect(await rejected).toMatchObject({ name: "AbortError" });
  expect(firstObserver.updates).toEqual([{ kind: "message", text: "hello" }]);
  expect(stored.get("a")).toBe("acp-1");
  const nextObserver = observer();
  const next = layer.run(request("a"), nextObserver, signal());
  await tick(); connections[0]!.prompts[1]!.response.resolve(result); await next;
  expect(nextObserver.states).toEqual(["continued"]);
});

test("remove aborts the active turn, closes its conversation and removes its mapping", async () => {
  const { layer, connections, stored } = setup();
  const turn = layer.run(request("a"), observer(), signal());
  const rejected = turn.catch((error: unknown) => error);
  await tick();
  await layer.remove("a");
  expect(stored.has("a")).toBe(false);
  expect(connections[0]!.calls).toContain("close acp-1");
  expect(connections[0]!.prompts[0]!.input.signal.aborted).toBe(true);
  connections[0]!.prompts[0]!.response.resolve(result);
  expect(await rejected).toMatchObject({ name: "AbortError" });
});

test("a CLI command may still be running after the last conversation closes", async () => {
  const { layer, connections } = setup();
  const turn = layer.run(request("a"), observer(), signal());
  await tick();
  const connection = connections[0]!;
  const prompt = connection.prompts[0]!;
  prompt.input.onUpdate({ kind: "tool-call", call: { toolCallId: "cmd", kind: "execute", name: "run_command" } });
  prompt.response.resolve(result);
  await turn;
  await layer.remove("a");
  await tick();
  expect(connection.calls).not.toContain("exit");
  await layer.close();
});

test("removing the last idle conversation retires its connection", async () => {
  const { layer, connections } = setup();
  const turn = layer.run(request("a"), observer(), signal());
  await tick();
  connections[0]!.prompts[0]!.response.resolve(result);
  await turn;
  await layer.remove("a");
  await tick();
  expect(connections[0]!.calls).toContain("exit");
  await layer.close();
});

test("removing one conversation does not retire a connection with another owner", async () => {
  const { layer, connections } = setup();
  const first = layer.run(request("a"), observer(), signal());
  const second = layer.run(request("b"), observer(), signal());
  await tick();
  for (const prompt of connections[0]!.prompts) prompt.response.resolve(result);
  await Promise.all([first, second]);
  await layer.remove("a");
  expect(connections[0]!.calls).not.toContain("exit");
  await layer.close();
});

test("removing the last owner does not retire a connection during model discovery", async () => {
  const { layer, connections } = setup();
  const turn = layer.run(request("a"), observer(), signal());
  await tick();
  const connection = connections[0]!;
  connection.prompts[0]!.response.resolve(result);
  await turn;
  const opening = deferred<AgentSession>();
  connection.newSession = () => opening.promise;
  const discovery = layer.listModels();
  await tick();
  await layer.remove("a");
  expect(connection.calls).not.toContain("exit");
  opening.resolve({ sessionId: "discovery", models, currentModel: "model" });
  await discovery;
  await layer.close();
});

test("removing an active owner keeps its connection until the prompt settles", async () => {
  const { layer, connections } = setup();
  const turn = layer.run(request("a"), observer(), signal()).catch((error: unknown) => error);
  await tick();
  const connection = connections[0]!;
  await layer.remove("a");
  expect(connection.calls).not.toContain("exit");
  connection.prompts[0]!.response.resolve(result);
  await turn;
  await tick();
  expect(connection.calls).toContain("exit");
  await layer.close();
});

test("a failed opening is retried by the next queued turn", async () => {
  const failure = new Error("opening");
  const connection = new FakeConnection();
  const open = connection.newSession.bind(connection);
  let attempts = 0;
  connection.newSession = async () => {
    attempts++;
    if (attempts === 1) throw failure;
    return open();
  };
  const layer = createSessionLayer({
    directory: "/repo",
    connect: async () => connection,
    store: { get: async () => undefined, set: async () => {}, remove: async () => {} },
    askPermission: async () => "allowed",
    onModels: () => {},
  });
  const first = layer.run(request("a"), observer(), signal()).catch((error: unknown) => error);
  const second = layer.run(request("a"), observer(), signal());
  expect(await first).toBe(failure);
  await tick(); connection.prompts[0]!.response.resolve(result); await second;
  expect(attempts).toBe(2);
});

test("a late permission rejection after cancellation is ignored", async () => {
  const { layer, connections, permit, setAsk } = setup();
  const pending = deferred<PermissionOutcome>();
  setAsk(() => pending.promise);
  const controller = new AbortController();
  const turn = layer.run(request("a"), observer(), controller.signal);
  const rejected = turn.catch((error: unknown) => error);
  await tick();
  const answer = permit(permission("acp-1"));
  await tick();
  controller.abort();
  expect(await answer).toEqual({ outcome: { outcome: "cancelled" } });
  pending.reject(new Error("late"));
  connections[0]!.prompts[0]!.response.reject(new Error("prompt"));
  expect(await rejected).toMatchObject({ name: "AbortError" });
});

test("pending permission is cancelled when its prompt finishes", async () => {
  const { layer, connections, permit, setAsk } = setup();
  const pending = deferred<PermissionOutcome>();
  setAsk(() => pending.promise);
  const turn = layer.run(request("a"), observer(), signal());
  await tick();
  const answer = permit(permission("acp-1"));
  await tick();
  connections[0]!.prompts[0]!.response.resolve(result);
  await turn;
  pending.resolve("allowed");
  expect(await answer).toEqual({ outcome: { outcome: "cancelled" } });
});

test("permission during model switching is cancelled without asking", async () => {
  const { layer, connections, permit, checks } = setup();
  await layer.listModels();
  const switchModel = deferred<void>();
  connections[0]!.setModel = () => switchModel.promise;
  const turn = layer.run(request("a", "other"), observer(), signal());
  await tick();
  expect(await permit(permission("acp-2"))).toEqual({ outcome: { outcome: "cancelled" } });
  expect(checks).toHaveLength(0);
  switchModel.resolve();
  await tick(); connections[0]!.prompts[0]!.response.resolve(result); await turn;
});

test("permission without allow_once is cancelled without asking", async () => {
  const { layer, connections, permit, checks } = setup();
  const turn = layer.run(request("a"), observer(), signal());
  await tick();
  expect(await permit({ ...permission("acp-1"), options: [{ kind: "allow_always", optionId: "always", name: "Always" }] })).toEqual({ outcome: { outcome: "cancelled" } });
  expect(checks).toHaveLength(0);
  connections[0]!.prompts[0]!.response.resolve(result); await turn;
});

test("remove invalidates an opening and all previously queued turns", async () => {
  const { layer, connections, stored } = setup();
  await layer.listModels();
  const opening = deferred<AgentSession>();
  const connection = connections[0]!;
  const open = connection.newSession.bind(connection);
  connection.newSession = () => opening.promise;
  const first = layer.run(request("a"), observer(), signal()).catch((error: unknown) => error);
  const queued = layer.run(request("a"), observer(), signal()).catch((error: unknown) => error);
  await tick(); await layer.remove("a");
  connection.newSession = open;
  opening.resolve({ sessionId: "late", models, currentModel: "model" });
  expect(await first).toMatchObject({ name: "AbortError" });
  expect(await queued).toMatchObject({ name: "AbortError" });
  await tick();
  expect(stored.has("a")).toBe(false);
  expect(connection.calls).toContain("close late");
  expect(connection.prompts).toHaveLength(0);
  const next = layer.run(request("a"), observer(), signal());
  await tick(); connection.prompts[0]!.response.resolve(result); await next;
});

test("close waits for an in-flight connection and its shutdown", async () => {
  const pending = deferred<AgentConnection>();
  const connection = new FakeConnection();
  const childClose = deferred<void>();
  connection.close = () => { connection.calls.push("exit"); return childClose.promise; };
  let count = 0;
  const layer = createSessionLayer({
    directory: "/repo",
    connect: () => { count++; return pending.promise; },
    store: { get: async () => undefined, set: async () => {}, remove: async () => {} },
    askPermission: async () => "allowed",
    onModels: () => {},
  });
  const turn = layer.run(request("a"), observer(), signal()).catch((error: unknown) => error);
  await tick();
  let done = false;
  const closed = layer.close().then(() => { done = true; });
  await tick(); expect(done).toBe(false);
  expect(await layer.listModels().catch((error: unknown) => error)).toMatchObject({ name: "AbortError" });
  expect(await layer.run(request("b"), observer(), signal()).catch((error: unknown) => error)).toMatchObject({ name: "AbortError" });
  expect(await Promise.race([turn, new Promise((resolve) => setTimeout(() => resolve("blocked"), 10))])).toMatchObject({ name: "AbortError" });
  pending.resolve(connection);
  await tick();
  expect(connection.calls).toContain("exit");
  expect(done).toBe(false);
  childClose.resolve(); await closed;
  expect(count).toBe(1);
});

test("abandonment releases the queue while storage removal is pending", async () => {
  const connection = new FakeConnection();
  const stored = new Map<string, string>();
  const removal = deferred<void>();
  const layer = createSessionLayer({
    directory: "/repo",
    connect: async () => connection,
    store: {
      get: async (id) => stored.get(id),
      set: async (id, value) => { stored.set(id, value); },
      remove: async (id) => { await removal.promise; stored.delete(id); },
    },
    askPermission: async () => "allowed",
    onModels: () => {},
  }, { cancelDeadlineMs: 5 });
  const controller = new AbortController();
  const first = layer.run(request("a"), observer(), controller.signal).catch((error: unknown) => error);
  await tick(); controller.abort();
  expect(await Promise.race([first, new Promise((resolve) => setTimeout(() => resolve("blocked"), 30))])).toMatchObject({ name: "AbortError" });
  const nextObserver = observer();
  const next = layer.run(request("a"), nextObserver, signal());
  await tick();
  expect(nextObserver.states).toEqual(["fresh"]);
  expect(connection.calls).not.toContain("resume acp-1");
  connection.prompts[1]!.response.resolve(result); await next;
  const third = layer.run(request("a"), observer(), signal());
  await tick();
  connection.prompts[2]!.response.resolve(result);
  await third;
  expect(connection.prompts[2]!.input.sessionId).toBe("acp-2");
  removal.resolve();
  await tick();
  expect(stored.get("a")).toBe("acp-2");
});

test("lost continuity recovers a replacement while its binding is pending", async () => {
  const connection = new FakeConnection();
  const stored = new Map<string, string>();
  const writes: string[] = [];
  const removal = deferred<void>();
  const layer = createSessionLayer({
    directory: "/repo", connect: async () => connection,
    store: {
      get: async (id) => stored.get(id),
      set: async (id, value) => { writes.push(value); stored.set(id, value); },
      remove: async (id) => { await removal.promise; stored.delete(id); },
    },
    askPermission: async () => "allowed", onModels() {},
  }, { cancelDeadlineMs: 5 });
  const controller = new AbortController();
  const first = layer.run(request("a"), observer(), controller.signal).catch((error: unknown) => error);
  await tick(); controller.abort(); await first;
  let attempts = 0;
  const continuity = { marker: "turn", prepare: async () => {
    if (++attempts === 1) throw new ConversationLost();
    return { history: undefined, partial: false, remaining: 0, recordSteer: async () => {}, reserve: async () => async () => {} };
  } };
  const next = layer.run({ ...request("a"), continuity }, observer(), signal());
  await tick();
  expect(attempts).toBe(2);
  expect(connection.calls).toContain("close acp-2");
  expect(connection.prompts[1]?.input.sessionId).toBe("acp-3");
  connection.prompts[1]!.response.resolve(result);
  await next;
  removal.resolve();
  await tick();
  expect(writes).not.toContain("acp-2");
  expect(stored.get("a")).toBe("acp-3");
  await layer.close();
});

test("recovery removes a pending binding whose write was already in flight", async () => {
  const connection = new FakeConnection();
  const stored = new Map<string, string>();
  const removal = deferred<void>();
  const writing = deferred<void>();
  const releaseWrite = deferred<void>();
  const preparing = deferred<void>();
  const failPrepare = deferred<void>();
  const layer = createSessionLayer({
    directory: "/repo", connect: async () => connection,
    store: {
      get: async id => stored.get(id),
      set: async (id, value) => {
        if (value === "acp-2") { writing.resolve(); await releaseWrite.promise; }
        stored.set(id, value);
      },
      remove: async id => { await removal.promise; stored.delete(id); },
    },
    askPermission: async () => "allowed", onModels() {},
  }, { cancelDeadlineMs: 5 });
  const controller = new AbortController();
  const first = layer.run(request("a"), observer(), controller.signal).catch((error: unknown) => error);
  await tick(); controller.abort(); await first;
  let attempts = 0;
  const continuity = { marker: "turn", prepare: async () => {
    if (++attempts === 1) {
      preparing.resolve();
      await failPrepare.promise;
      throw new ConversationLost();
    }
    return { history: undefined, partial: false, remaining: 0, recordSteer: async () => {}, reserve: async () => async () => {} };
  } };
  const next = layer.run({ ...request("a"), continuity }, observer(), signal());
  await preparing.promise;
  removal.resolve();
  await writing.promise;
  failPrepare.resolve();
  await tick();
  expect(connection.calls).toContain("close acp-2");
  expect(attempts).toBe(1);
  releaseWrite.resolve();
  await tick();
  expect(attempts).toBe(2);
  expect(connection.calls).not.toContain("resume acp-2");
  expect(connection.prompts[1]?.input.sessionId).toBe("acp-3");
  connection.prompts[1]!.response.resolve(result);
  await next;
  expect(stored.get("a")).toBe("acp-3");
  await layer.close();
});

test("native rebind fails closed while replacement binding removal is pending", async () => {
  const connection = new FakeConnection();
  Object.assign(connection, { canRebind: true });
  const stored = new Map<string, string>();
  const removal = deferred<void>();
  const layer = createSessionLayer({
    directory: "/repo", connect: async () => connection,
    store: {
      get: async (id) => stored.get(id),
      set: async (id, value) => { stored.set(id, value); },
      remove: async (id) => { await removal.promise; stored.delete(id); },
    },
    askPermission: async () => "allowed", onModels() {},
  }, { cancelDeadlineMs: 5 });
  const controller = new AbortController();
  const first = layer.run(request("a"), observer(), controller.signal).catch((error: unknown) => error);
  await tick(); controller.abort(); await first;
  const next = layer.run(request("a"), observer(), signal());
  await tick(); connection.prompts[1]!.response.resolve(result); await next;
  const rebind = layer.run({ ...request("a"), native: { tools: [], emit() {} } }, observer(), signal()).catch((error: unknown) => error);
  await tick();
  connection.prompts[2]?.response.resolve(result);
  expect(await rebind).toMatchObject({ name: "AbortError" });
  expect(connection.calls).not.toContain("close acp-2");
  expect(connection.prompts).toHaveLength(2);
  removal.resolve();
  await tick();
  await layer.close();
});

test("a failed tombstone removal cannot authorize another replacement turn", async () => {
  const connection = new FakeConnection();
  const stored = new Map<string, string>();
  const removal = deferred<void>();
  const layer = createSessionLayer({
    directory: "/repo", connect: async () => connection,
    store: {
      get: async (id) => stored.get(id),
      set: async (id, value) => { stored.set(id, value); },
      remove: async (id) => { await removal.promise; stored.delete(id); },
    },
    askPermission: async () => "allowed", onModels() {},
  }, { cancelDeadlineMs: 5 });
  const controller = new AbortController();
  const first = layer.run(request("a"), observer(), controller.signal).catch((error: unknown) => error);
  await tick(); controller.abort(); await first;
  const next = layer.run(request("a"), observer(), signal());
  await tick(); connection.prompts[1]!.response.resolve(result); await next;
  removal.reject(new Error("storage"));
  await tick();
  expect(await layer.run(request("a"), observer(), signal()).catch((error: unknown) => error)).toMatchObject({ name: "AbortError" });
  expect(connection.prompts).toHaveLength(2);
  await layer.close();
});

test("a replacement continues while the real store's previous removal is pending", async () => {
  const values = new Map<string, unknown>();
  const removal = deferred<void>();
  const storage: PluginContext["storage"] = {
    async get(key) { return values.get(key) as Awaited<ReturnType<PluginContext["storage"]["get"]>>; },
    async set(key, value) { values.set(key, value); },
    async remove(key) { await removal.promise; values.delete(key); },
  };
  const connection = new FakeConnection();
  const layer = createSessionLayer({
    directory: "/repo", connect: async () => connection, store: createConversationStore(storage, "/repo"),
    askPermission: async () => "allowed", onModels() {},
  }, { cancelDeadlineMs: 5 });
  const controller = new AbortController();
  const first = layer.run(request("a"), observer(), controller.signal).catch((error: unknown) => error);
  await tick(); controller.abort(); await first;
  for (let index = 1; index <= 2; index++) {
    const turn = layer.run(request("a"), observer(), signal());
    await tick();
    expect(connection.prompts[index]?.input.sessionId).toBe("acp-2");
    connection.prompts[index]!.response.resolve(result);
    await turn;
  }
  removal.resolve();
  await tick();
  await layer.close();
});

test("a pending replacement stops when its connection generation changes", async () => {
  const values = new Map<string, unknown>();
  const removal = deferred<void>();
  const storage: PluginContext["storage"] = {
    async get(key) { return values.get(key) as Awaited<ReturnType<PluginContext["storage"]["get"]>>; },
    async set(key, value) { values.set(key, value); },
    async remove(key) { await removal.promise; values.delete(key); },
  };
  const connection = new FakeConnection();
  const layer = createSessionLayer({
    directory: "/repo", connect: async () => connection, store: createConversationStore(storage, "/repo"),
    askPermission: async () => "allowed", onModels() {},
  }, { cancelDeadlineMs: 5 });
  const controller = new AbortController();
  const first = layer.run(request("a"), observer(), controller.signal).catch((error: unknown) => error);
  await tick(); controller.abort(); await first;
  const next = layer.run(request("a"), observer(), signal());
  await tick(); connection.prompts[1]!.response.resolve(result); await next;
  await noteConnection(storage, "removed");
  const third = layer.run(request("a"), observer(), signal()).catch((error: unknown) => error);
  await tick();
  connection.prompts[2]?.response.resolve(result);
  expect(await third).toMatchObject({ name: "AbortError" });
  expect(connection.prompts).toHaveLength(2);
  removal.resolve();
  await tick();
  await layer.close();
});

test("a failed model switch preserves the previous model for the next turn", async () => {
  const { layer, connections } = setup();
  const first = layer.run(request("a"), observer(), signal());
  await tick(); connections[0]!.prompts[0]!.response.resolve(result); await first;
  const failure = new Error("switch");
  connections[0]!.setModel = async () => { throw failure; };
  expect(await layer.run(request("a", "other"), observer(), signal()).catch((error: unknown) => error)).toBe(failure);
  const next = layer.run(request("a"), observer(), signal());
  await tick(); connections[0]!.prompts[1]!.response.resolve(result); await next;
});

test("remove waits for an opening store write before removing its mapping", async () => {
  const connection = new FakeConnection();
  const write = deferred<void>();
  const stored = new Map<string, string>();
  const layer = createSessionLayer({
    directory: "/repo",
    connect: async () => connection,
    store: {
      get: async (id) => stored.get(id),
      set: async (id, value) => { await write.promise; stored.set(id, value); },
      remove: async (id) => { stored.delete(id); },
    },
    askPermission: async () => "allowed",
    onModels: () => {},
  });
  const first = layer.run(request("a"), observer(), signal()).catch((error: unknown) => error);
  await tick();
  const removal = layer.remove("a");
  write.resolve();
  await removal;
  expect(await first).toMatchObject({ name: "AbortError" });
  expect(stored.has("a")).toBe(false);
  expect(connection.prompts).toHaveLength(0);
});

test("closing the layer cancels pending permissions and aborts the active prompt", async () => {
  const { layer, connections, permit, setAsk } = setup();
  const pending = deferred<PermissionOutcome>();
  setAsk(() => pending.promise);
  const turn = layer.run(request("a"), observer(), signal()).catch((error: unknown) => error);
  await tick();
  const answer = permit(permission("acp-1"));
  await tick();
  await layer.close();
  expect(await answer).toEqual({ outcome: { outcome: "cancelled" } });
  expect(await turn).toMatchObject({ name: "AbortError" });
  expect(connections[0]!.prompts[0]!.input.signal.aborted).toBe(true);
  pending.reject(new Error("late"));
});

test("closeSession failure does not block removal or subsequent turns", async () => {
  const { layer, connections, stored } = setup();
  const first = layer.run(request("a"), observer(), signal());
  await tick(); connections[0]!.prompts[0]!.response.resolve(result); await first;
  connections[0]!.closeSession = async () => { throw new Error("unresponsive"); };
  await layer.remove("a");
  expect(stored.has("a")).toBe(false);
  const next = layer.run(request("a"), observer(), signal());
  await tick(); connections[0]!.prompts[1]!.response.resolve(result); await next;
});

test("retired connection cannot authorize a resumed session", async () => {
  const { layer, connections, handlers, checks } = setup();
  const first = layer.run(request("a"), observer(), signal());
  await tick(); connections[0]!.prompts[0]!.response.resolve(result); await first;
  connections[0]!.exit.resolve(); await tick();
  const next = layer.run(request("a"), observer(), signal());
  await tick();
  expect(await handlers[0]!(permission("acp-1"), signal())).toEqual({ outcome: { outcome: "cancelled" } });
  expect(checks).toHaveLength(0);
  expect(await handlers[1]!(permission("acp-1"), signal())).toEqual({ outcome: { outcome: "selected", optionId: "allow" } });
  connections[1]!.prompts[0]!.response.resolve(result); await next;
});

test("permission signal aborts when a prompt finishes and when the agent withdraws", async () => {
  const { layer, connections, permit, setAsk } = setup();
  const signals: AbortSignal[] = [];
  const pending = deferred<PermissionOutcome>();
  setAsk((_check, permissionSignal) => { signals.push(permissionSignal); return pending.promise; });
  const turn = layer.run(request("a"), observer(), signal());
  await tick();
  const withdrawn = new AbortController();
  const first = permit(permission("acp-1"), withdrawn.signal);
  await tick(); withdrawn.abort();
  expect(await first).toEqual({ outcome: { outcome: "cancelled" } });
  expect(signals[0]!.aborted).toBe(true);
  const second = permit(permission("acp-1"));
  await tick();
  connections[0]!.prompts[0]!.response.resolve(result); await turn;
  expect(await second).toEqual({ outcome: { outcome: "cancelled" } });
  expect(signals[1]!.aborted).toBe(true);
  pending.reject(new Error("late"));
});

test("a model timeout before the first prompt leaves the resumed conversation empty", async () => {
  const { layer, connections } = setup();
  await layer.listModels();
  connections[0]!.setModel = async () => { throw new AgentFailure("unresponsive", "timeout"); };
  await expect(layer.run(request("a", "other"), observer(), signal())).rejects.toThrow("timeout");
  const seen = observer();
  const next = layer.run(request("a"), seen, signal());
  await tick();
  expect(seen.states).toEqual(["fresh"]);
  connections[1]!.prompts[0]!.response.resolve(result);
  await next;
  await layer.close();
});

test("unresponsive model switch retires the connection and retries after resume", async () => {
  const { layer, connections } = setup();
  const first = layer.run(request("a"), observer(), signal());
  await tick(); connections[0]!.prompts[0]!.response.resolve(result); await first;
  const failure = new AgentFailure("unresponsive", "timeout");
  connections[0]!.setModel = async () => { throw failure; };
  expect(await layer.run(request("a", "other"), observer(), signal()).catch((error: unknown) => error)).toBe(failure);
  await tick();
  expect(connections[0]!.calls).toContain("exit");
  const next = layer.run(request("a", "other"), observer(), signal());
  await tick();
  expect(connections[1]!.calls).toContain("resume acp-1");
  expect(connections[1]!.calls).toContain("model acp-1 other");
  connections[1]!.prompts[0]!.response.resolve(result); await next;
});

test("replacement waits for a retired connection to close", async () => {
  const { layer, connections } = setup();
  const first = layer.run(request("a"), observer(), signal());
  await tick();
  connections[0]!.prompts[0]!.response.resolve(result);
  await first;
  const closing = deferred<void>();
  connections[0]!.close = () => closing.promise;
  connections[0]!.setModel = async () => { throw new AgentFailure("unresponsive", "timeout"); };
  await expect(layer.run(request("a", "other"), observer(), signal())).rejects.toThrow("timeout");
  const next = layer.run(request("a"), observer(), signal());
  await tick();
  expect(connections).toHaveLength(1);
  closing.resolve();
  await tick();
  expect(connections).toHaveLength(2);
  connections[1]!.prompts[0]!.response.resolve(result);
  await next;
  await layer.close();
});

test("the same connection is closed once when shutdown and exit overlap", async () => {
  const { layer, connections } = setup();
  await layer.listModels();
  const connection = connections[0]!;
  const pending = deferred<void>();
  let closes = 0;
  connection.close = () => { closes++; return pending.promise; };
  const closing = layer.close();
  connection.exit.resolve();
  await tick();
  expect(closes).toBe(1);
  pending.resolve();
  await closing;
});

test("unresponsive opening retires the connection before retry", async () => {
  const { layer, connections } = setup();
  await layer.listModels();
  const failure = new AgentFailure("unresponsive", "timeout");
  connections[0]!.newSession = async () => { throw failure; };
  expect(await layer.run(request("a"), observer(), signal()).catch((error: unknown) => error)).toBe(failure);
  await tick(); expect(connections[0]!.calls).toContain("exit");
  const next = layer.run(request("a"), observer(), signal());
  await tick(); connections[1]!.prompts[0]!.response.resolve(result); await next;
});

test("close waits for an established connection to shut down", async () => {
  const { layer, connections } = setup();
  await layer.listModels();
  const pending = deferred<void>();
  connections[0]!.close = () => pending.promise;
  let finished = false;
  const closing = layer.close().then(() => { finished = true; });
  await tick();
  expect(finished).toBe(false);
  pending.resolve();
  await closing;
  expect(finished).toBe(true);
});

test("unresponsive resume and closeSession retire the connection", async () => {
  const { layer, connections, stored } = setup();
  await layer.listModels();
  stored.set("a", "saved");
  const failure = new AgentFailure("unresponsive", "timeout");
  connections[0]!.resumeSession = async () => { throw failure; };
  expect(await layer.run(request("a"), observer(), signal()).catch((error: unknown) => error)).toBe(failure);
  await tick();
  expect(connections[0]!.calls).toContain("exit");
  await layer.listModels();
  connections[1]!.closeSession = async () => { throw failure; };
  expect(await layer.listModels().catch((error: unknown) => error)).toBe(failure);
  await tick();
  expect(connections[1]!.calls).toContain("exit");
});

test("answered permissions end their own signal without aborting the turn", async () => {
  const { layer, connections, permit, setAsk } = setup();
  let permissionSignal: AbortSignal | undefined;
  setAsk(async (_check, value) => { permissionSignal = value; return "allowed"; });
  const turn = layer.run(request("a"), observer(), signal());
  await tick();
  expect(await permit(permission("acp-1"))).toEqual({ outcome: { outcome: "selected", optionId: "allow" } });
  expect(permissionSignal?.aborted).toBe(true);
  expect(connections[0]!.prompts[0]!.input.signal.aborted).toBe(false);
  connections[0]!.prompts[0]!.response.resolve(result); await turn;
});

test("an already withdrawn permission does not ask the host", async () => {
  const { layer, connections, permit, checks } = setup();
  const turn = layer.run(request("a"), observer(), signal());
  await tick();
  const incoming = new AbortController();
  incoming.abort();
  expect(await permit(permission("acp-1"), incoming.signal)).toEqual({ outcome: { outcome: "cancelled" } });
  expect(checks).toHaveLength(0);
  connections[0]!.prompts[0]!.response.resolve(result); await turn;
});

test("beforePrompt follows conversation and model switch immediately before prompt", async () => {
  const { layer, connections } = setup();
  await layer.listModels();
  const events: string[] = [];
  const connection = connections[0]!;
  connection.setModel = async () => { events.push("model"); };
  const prompt = connection.prompt.bind(connection);
  connection.prompt = (input) => { events.push("prompt"); return prompt(input); };
  const turn = layer.run(request("a", "other"), {
    ...observer(), onConversation: () => { events.push("conversation"); },
    beforePrompt: async () => { events.push("before"); },
  }, signal());
  await tick();
  expect(events).toEqual(["conversation", "model", "before", "prompt"]);
  connection.prompts[0]!.response.resolve(result); await turn;
});

test("beforePrompt rejection stops the turn and preserves its error", async () => {
  const { layer, connections, permit, checks } = setup();
  const controller = new AbortController();
  const gate = deferred<void>();
  const first = layer.run(request("a"), { ...observer(), beforePrompt: () => gate.promise }, controller.signal).catch((error: unknown) => error);
  await tick();
  expect(await permit(permission("acp-1"))).toEqual({ outcome: { outcome: "cancelled" } });
  const failure = new Error("write");
  controller.abort(); gate.reject(failure);
  expect(await first).toBe(failure);
  expect(checks).toHaveLength(0);
  expect(connections[0]!.prompts).toHaveLength(0);
  const second = layer.run(request("a"), observer(), signal());
  await tick();
  expect(connections[0]!.prompts).toHaveLength(1);
  connections[0]!.prompts[0]!.response.resolve(result); await second;
});

test("stop during checkpoint reservation rolls back only the unsent reservation", async () => {
  const { layer, connections } = setup();
  const controller = new AbortController();
  const gate = deferred<void>();
  const started = deferred<void>();
  let rolledBack = false;
  const continuity = { marker: "turn", prepare: async () => ({
    history: undefined,
    partial: false,
    remaining: 0,
    async recordSteer() {},
    async reserve() {
      started.resolve();
      await gate.promise;
      return async () => { rolledBack = true; };
    },
  }) };
  const turn = layer.run({ ...request("a"), continuity }, observer(), controller.signal).catch((error: unknown) => error);
  await started.promise;
  controller.abort();
  gate.resolve();
  expect(await turn).toMatchObject({ name: "AbortError" });
  await tick();
  expect(rolledBack).toBe(true);
  expect(connections[0]!.prompts).toHaveLength(0);
});

test("the session waits for steering finalization before completing", async () => {
  const { layer, connections } = setup();
  const gate = deferred<void>();
  const continuity = { marker: "turn", prepare: async () => ({
    history: undefined, partial: false, remaining: 100, recordSteer: async () => {},
    reserve: async () => async () => {},
  }) };
  let finished = false;
  let eligible: (() => boolean) | undefined;
  const turn = layer.run({ ...request("a"), continuity }, {
    ...observer(),
    onSteer: (_send, check) => { eligible = check; return () => {}; },
    drainSteers: () => gate.promise,
  }, signal()).then(value => { finished = true; return value; });
  await tick();
  const prompt = connections[0]!.prompts[0]!;
  expect(prompt.input.onSteer).toBeDefined();
  prompt.input.onSteer!(() => true);
  expect(eligible!()).toBe(true);
  prompt.response.resolve(result);
  await tick();
  expect(finished).toBe(false);
  gate.resolve();
  expect(await turn).toEqual(result);
  await layer.close();
});

test("a failed prompt still waits for steering finalization", async () => {
  const { layer, connections } = setup();
  const gate = deferred<void>();
  const failure = new Error("transport failed");
  let finished = false;
  const turn = layer.run(request("a"), {
    ...observer(), drainSteers: () => gate.promise,
  }, signal()).catch(error => { finished = true; return error; });
  await tick();
  connections[0]!.prompts[0]!.response.reject(failure);
  await tick();
  expect(finished).toBe(false);
  gate.resolve();
  expect(await turn).toBe(failure);
  await layer.close();
});

test("a stuck steering finalizer cannot block cancellation or reuse the conversation", async () => {
  const { layer, connections, stored } = setup({ cancelDeadlineMs: 20, steeringDrainMs: 20 });
  const gate = deferred<void>();
  const controller = new AbortController();
  const sessionID = "steering-timeout-unique";
  const first = layer.run(request(sessionID), { ...observer(), drainSteers: () => gate.promise }, controller.signal)
    .catch((error: unknown) => error);
  await tick();
  controller.abort();
  stored.set(sessionID, "newer-binding");
  connections[0]!.prompts[0]!.response.resolve(result);
  const timeout = () => new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 500));
  expect(await Promise.race([first, timeout()])).toBeInstanceOf(Error);
  expect(stored.get(sessionID)).toBe("newer-binding");
  const second = layer.run(request(sessionID), observer(), signal()).catch((error: unknown) => error);
  expect(await Promise.race([second, timeout()])).toBeInstanceOf(Error);
  expect(connections[0]!.prompts).toHaveLength(1);
  gate.resolve();
  await tick();
  expect(stored.get(sessionID)).toBe("newer-binding");
  let prepared = false;
  const continuity = { marker: "old", prepare: async () => {
    prepared = true;
    throw new Error("The old checkpoint was reused");
  } };
  const third = layer.run({ ...request(sessionID), continuity }, observer(), signal()).catch((error: unknown) => error);
  expect(await Promise.race([third, timeout()])).toBeInstanceOf(Error);
  expect(prepared).toBe(false);
  expect(connections[0]!.prompts).toHaveLength(1);
  const other = layer.run(request("b"), observer(), signal());
  await tick();
  connections[0]!.prompts[1]!.response.resolve(result);
  expect(await other).toEqual(result);
  await layer.close();
  const replacement = setup({ cancelDeadlineMs: 20, steeringDrainMs: 20 });
  const afterReload = replacement.layer.run(request(sessionID), observer(), signal()).catch((error: unknown) => error);
  expect(await Promise.race([afterReload, timeout()])).toBeInstanceOf(Error);
  expect(replacement.connections).toHaveLength(0);
  await replacement.layer.close();
});

test("a failed steering finalizer invalidates the conversation", async () => {
  const { layer, connections } = setup();
  const sessionID = "steering-drain-rejection-unique";
  const failure = new Error("steering write failed");
  const turn = layer.run(request(sessionID), {
    ...observer(), drainSteers: async () => { throw failure; },
  }, signal()).catch((error: unknown) => error);
  await tick();
  connections[0]!.prompts[0]!.response.resolve(result);
  expect(await turn).toBe(failure);
  const next = await layer.run(request(sessionID), observer(), signal()).catch((error: unknown) => error);
  expect(next).toBeInstanceOf(Error);
  expect(connections[0]!.prompts).toHaveLength(1);
  await layer.close();
});

test.each(["outbox", "checkpoint"] as const)("stop bounds a stuck steering %s write", async (stuck) => {
  const { layer, connections } = setup({ cancelDeadlineMs: 20, steeringDrainMs: 20 });
  const sessionID = `stuck-steering-${stuck}`;
  const gate = deferred<void>();
  const started = deferred<void>();
  const wait = async () => { started.resolve(); await gate.promise; };
  let handler: SteeringHandler | undefined;
  const steering = createSteering({
    sessionID, register: next => { handler = next; return () => { handler = undefined; }; },
    owned: () => true, pending: async () => ["steer"],
    handover: async () => { if (stuck === "outbox") await wait(); }, fail: () => {},
  });
  const continuity = { marker: "turn", prepare: async () => ({
    history: undefined, remaining: 1000,
    partial: false,
    recordSteer: async () => { if (stuck === "checkpoint") await wait(); },
    reserve: async () => async () => {},
  }) };
  const controller = new AbortController();
  const turn = layer.run({ ...request(sessionID), continuity }, {
    ...observer(), onSteer: steering.offer, drainSteers: steering.drain,
  }, controller.signal).catch((error: unknown) => error);
  await tick();
  const prompt = connections[0]!.prompts[0]!;
  const unregister = prompt.input.onSteer!(() => true);
  const offered = handler!({ sessionID, messageID: "steer", text: "redirect" }, async () => true);
  await started.promise;
  controller.abort();
  unregister();
  prompt.response.resolve(result);
  const timeout = new Promise<"timeout">(resolve => setTimeout(() => resolve("timeout"), 500));
  expect(await Promise.race([turn, timeout])).toBeInstanceOf(Error);
  const next = await layer.run(request(sessionID), observer(), signal()).catch((error: unknown) => error);
  expect(next).toBeInstanceOf(Error);
  expect(connections[0]!.prompts).toHaveLength(1);
  gate.resolve();
  await offered;
  await layer.close();
});

test("abort during a successful beforePrompt prevents prompt", async () => {
  const { layer, connections } = setup();
  const controller = new AbortController();
  const gate = deferred<void>();
  const turn = layer.run(request("a"), { ...observer(), beforePrompt: () => gate.promise }, controller.signal).catch((error: unknown) => error);
  await tick(); controller.abort(); gate.resolve();
  expect(await turn).toMatchObject({ name: "AbortError" });
  expect(connections[0]!.prompts).toHaveLength(0);
});

test("delivery gate rejection leaves the same conversation usable but still empty", async () => {
  const { layer, connections } = setup();
  const failure = new Error("storage");
  const first = layer.run(request("a"), { ...observer(), beforePrompt: async () => { throw failure; } }, signal()).catch((error: unknown) => error);
  const nextObserver = observer();
  const second = layer.run(request("a"), nextObserver, signal());
  expect(await first).toBe(failure);
  await tick();
  expect(nextObserver.states).toEqual(["fresh"]);
  expect(connections[0]!.calls.filter((call) => call.startsWith("new "))).toHaveLength(1);
  expect(connections[0]!.prompts).toHaveLength(1);
  connections[0]!.prompts[0]!.response.resolve(result);
  await second;
});

test("shutdown deadline covers an unresolved connect", async () => {
  const pending = deferred<AgentConnection>();
  const layer = createSessionLayer({
    directory: "/repo", connect: () => pending.promise,
    store: { get: async () => undefined, set: async () => {}, remove: async () => {} },
    askPermission: async () => "allowed", onModels: () => {},
  }, { closeDeadlineMs: 5 });
  const turn = layer.run(request("a"), observer(), signal()).catch((error: unknown) => error);
  await tick();
  expect(await layer.close().catch((error: unknown) => error)).toMatchObject({ reason: "other", message: "The Antigravity CLI did not exit." });
  expect(await turn).toMatchObject({ name: "AbortError" });
  const connection = new FakeConnection();
  pending.resolve(connection);
  await tick();
  expect(connection.calls).toContain("exit");
});

test("shutdown succeeds when an in-flight connect rejects", async () => {
  const pending = deferred<AgentConnection>();
  const layer = createSessionLayer({
    directory: "/repo", connect: () => pending.promise,
    store: { get: async () => undefined, set: async () => {}, remove: async () => {} },
    askPermission: async () => "allowed", onModels: () => {},
  }, { closeDeadlineMs: 30 });
  const turn = layer.run(request("a"), observer(), signal()).catch((error: unknown) => error);
  await tick();
  const closing = layer.close();
  pending.reject(new Error("connect"));
  await closing;
  expect(await turn).toMatchObject({ name: "AbortError" });
});

test("shutdown reports an earlier retired connection close failure", async () => {
  const { layer, connections } = setup({ closeDeadlineMs: 20 });
  await layer.listModels();
  connections[0]!.close = async () => { throw new Error("close"); };
  connections[0]!.newSession = async () => { throw new AgentFailure("unresponsive", "timeout"); };
  await layer.run(request("a"), observer(), signal()).catch(() => {});
  await tick();
  expect(await layer.close().catch((error: unknown) => error)).toMatchObject({ reason: "other", message: "The Antigravity CLI did not exit." });
});

test("shutdown reports a current connection close failure", async () => {
  const { layer, connections } = setup();
  await layer.listModels();
  connections[0]!.close = async () => { throw new Error("close"); };
  expect(await layer.close().catch((error: unknown) => error)).toMatchObject({ reason: "other", message: "The Antigravity CLI did not exit." });
});

test("permission cleanup delays only the same session queue", async () => {
  const { layer, connections, permit, setAsk } = setup({ permissionDrainMs: 100 });
  const cleanup = deferred<PermissionOutcome>();
  setAsk(() => cleanup.promise);
  const first = layer.run(request("a"), observer(), signal());
  await tick(); const answer = permit(permission("acp-1")); await tick();
  connections[0]!.prompts[0]!.response.resolve(result);
  await first; await answer;
  const next = layer.run(request("a"), observer(), signal());
  const other = layer.run(request("b"), observer(), signal());
  await tick();
  expect(connections[0]!.prompts).toHaveLength(2);
  expect(connections[0]!.prompts[1]!.input.sessionId).not.toBe("acp-1");
  cleanup.resolve("denied");
  await tick(); expect(connections[0]!.prompts).toHaveLength(3);
  connections[0]!.prompts[1]!.response.resolve(result);
  connections[0]!.prompts[2]!.response.resolve(result);
  await Promise.all([next, other]);
});

test("permission drain deadline releases the next turn", async () => {
  const { layer, connections, permit, setAsk } = setup({ permissionDrainMs: 5 });
  const cleanup = deferred<PermissionOutcome>();
  setAsk(() => cleanup.promise);
  const first = layer.run(request("a"), observer(), signal());
  await tick(); const answer = permit(permission("acp-1")); await tick();
  connections[0]!.prompts[0]!.response.resolve(result); await first; await answer;
  const next = layer.run(request("a"), observer(), signal());
  await new Promise((resolve) => setTimeout(resolve, 15));
  expect(connections[0]!.prompts).toHaveLength(2);
  connections[0]!.prompts[1]!.response.resolve(result); await next;
  cleanup.reject(new Error("late"));
});

test("shutdown waits for a retired connection's in-flight close", async () => {
  const { layer, connections } = setup({ closeDeadlineMs: 100 });
  await layer.listModels();
  const pending = deferred<void>();
  connections[0]!.close = () => pending.promise;
  connections[0]!.newSession = async () => { throw new AgentFailure("unresponsive", "timeout"); };
  await layer.run(request("a"), observer(), signal()).catch(() => {});
  let finished = false;
  const closing = layer.close().then(() => { finished = true; });
  await tick(); expect(finished).toBe(false);
  pending.resolve(); await closing;
  expect(finished).toBe(true);
});

test("shutdown rejects when a connection does not exit by the deadline", async () => {
  const { layer, connections } = setup({ closeDeadlineMs: 5 });
  await layer.listModels();
  const pending = deferred<void>();
  connections[0]!.close = () => pending.promise;
  const closing = layer.close();
  expect(layer.close()).toBe(closing);
  const failure = await closing.catch((error: unknown) => error);
  expect(failure).toMatchObject({ reason: "other", message: "The Antigravity CLI did not exit." });
  expect(await layer.close().catch((error: unknown) => error)).toBe(failure);
  pending.resolve();
});

test("early failures and invalidated turns never call beforePrompt", async () => {
  const { layer, connections } = setup();
  await layer.listModels();
  let called = 0;
  const observed = { ...observer(), beforePrompt: async () => { called++; } };
  const failure = new Error("model");
  connections[0]!.setModel = async () => { throw failure; };
  expect(await layer.run(request("a", "other"), observed, signal()).catch((error: unknown) => error)).toBe(failure);
  const controller = new AbortController();
  controller.abort();
  expect(await layer.run(request("a"), observed, controller.signal).catch((error: unknown) => error)).toMatchObject({ name: "AbortError" });
  const opening = deferred<AgentSession>();
  connections[0]!.newSession = () => opening.promise;
  const removed = layer.run(request("b"), observed, signal()).catch((error: unknown) => error);
  const queued = layer.run(request("b"), observed, signal()).catch((error: unknown) => error);
  await tick(); await layer.remove("b");
  opening.resolve({ sessionId: "late", models, currentModel: "model" });
  expect(await removed).toMatchObject({ name: "AbortError" });
  expect(await queued).toMatchObject({ name: "AbortError" });
  const failed = new Error("opening");
  connections[0]!.newSession = async () => { throw failed; };
  expect(await layer.run(request("c"), observed, signal()).catch((error: unknown) => error)).toBe(failed);
  await layer.close();
  expect(await layer.run(request("d"), observed, signal()).catch((error: unknown) => error)).toMatchObject({ name: "AbortError" });
  expect(called).toBe(0);
});

test("a turn without permission tasks releases its queue immediately", async () => {
  const { layer, connections } = setup({ permissionDrainMs: 100 });
  const first = layer.run(request("a"), observer(), signal());
  const second = layer.run(request("a"), observer(), signal());
  await tick();
  connections[0]!.prompts[0]!.response.resolve(result);
  await first; await tick();
  expect(connections[0]!.prompts).toHaveLength(2);
  connections[0]!.prompts[1]!.response.resolve(result); await second;
});
