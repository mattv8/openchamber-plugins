import { expect, test } from "bun:test";
import { createConversationStore, noteConnection } from "../src/plugin/conversation-store.js";
import type { PluginContext } from "../src/plugin/host.js";

test("stores, reads and removes conversation IDs under the session prefix", async () => {
  const values = new Map<string, unknown>();
  const storage: PluginContext["storage"] = {
    async get(key) { return values.get(key) as Awaited<ReturnType<PluginContext["storage"]["get"]>>; },
    async set(key, value) { values.set(key, value); },
    async remove(key) { values.delete(key); },
  };
  const store = createConversationStore(storage, "/repo");
  await store.set("session", "acp");
  expect(values.get("conversation:session")).toEqual({ version: 1, directory: "/repo", sessionId: "acp" });
  expect(await store.get("session")).toBe("acp");
  for (const value of ["", 42, null, {}, []]) {
    values.set("conversation:session", value);
    expect(await store.get("session")).toBeUndefined();
  }
  await store.remove("session");
  expect(values.has("conversation:session")).toBe(false);
});

test("a directory removal cannot erase a concurrent replacement binding", async () => {
  const values = new Map<string, unknown>();
  let release!: () => void;
  let entered!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const deleting = new Promise<void>((resolve) => { entered = resolve; });
  const storage: PluginContext["storage"] = {
    async get(key) { return values.get(key) as Awaited<ReturnType<PluginContext["storage"]["get"]>>; },
    async set(key, value) { values.set(key, value); },
    async remove(key) { entered(); await blocked; values.delete(key); },
  };
  const a = createConversationStore(storage, "/a");
  const b = createConversationStore(storage, "/b");
  await a.set("session", "a");
  const removal = a.remove("session");
  await deleting;
  const replacement = b.set("session", "b");
  await Promise.resolve();
  release();
  await Promise.all([removal, replacement]);
  expect(await b.get("session")).toBe("b");
});

test("conditional removal preserves a newer binding in the same directory", async () => {
  const values = new Map<string, unknown>();
  const storage: PluginContext["storage"] = {
    async get(key) { return values.get(key) as Awaited<ReturnType<PluginContext["storage"]["get"]>>; },
    async set(key, value) { values.set(key, value); },
    async remove(key) { values.delete(key); },
  };
  const store = createConversationStore(storage, "/a");
  await store.set("session", "old");
  const revision = await store.revision!("session");
  await store.set("session", "new");
  expect(await store.removeIfRevision!("session", revision)).toBe(false);
  expect(await store.get("session")).toBe("new");
});

test("a blocked removal does not block another session or connection generation", async () => {
  const values = new Map<string, unknown>();
  let release!: () => void;
  let entered!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const deleting = new Promise<void>((resolve) => { entered = resolve; });
  const storage: PluginContext["storage"] = {
    async get(key) { return values.get(key) as Awaited<ReturnType<PluginContext["storage"]["get"]>>; },
    async set(key, value) { values.set(key, value); },
    async remove(key) { entered(); await blocked; values.delete(key); },
  };
  const store = createConversationStore(storage, "/a");
  await store.set("a", "old");
  const removal = store.remove("a");
  await deleting;
  await store.set("b", "other");
  await noteConnection(storage, "removed");
  expect(values.get("conversation:b")).toMatchObject({ sessionId: "other" });
  release();
  await removal;
});

test("conditional binding writes reject changes to the directory or connection generation", async () => {
  const values = new Map<string, unknown>();
  const storage: PluginContext["storage"] = {
    async get(key) { return values.get(key) as Awaited<ReturnType<PluginContext["storage"]["get"]>>; },
    async set(key, value) { values.set(key, value); },
    async remove(key) { values.delete(key); },
  };
  const a = createConversationStore(storage, "/a");
  const b = createConversationStore(storage, "/b");
  const initial = await a.revision!("session");
  await b.set("session", "b");
  expect(await a.setIfRevision!({ sessionID: "session", sessionId: "a", revision: initial, valid: () => true })).toBe(false);
  expect(await b.get("session")).toBe("b");
  const next = await b.revision!("session");
  await noteConnection(storage, "removed");
  expect(await b.setIfRevision!({ sessionID: "session", sessionId: "b", revision: next, valid: () => true })).toBe(false);
  expect(await b.get("session")).toBeUndefined();
  await b.remove("session");
  expect(await b.setIfVacant!({ sessionID: "session", sessionId: "b", revision: next, valid: () => true })).toBe(false);
});

test("a generation change during a conditional write cannot authorize the old binding", async () => {
  const values = new Map<string, unknown>();
  let release!: () => void;
  let entered!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const writing = new Promise<void>((resolve) => { entered = resolve; });
  const storage: PluginContext["storage"] = {
    async get(key) { return values.get(key) as Awaited<ReturnType<PluginContext["storage"]["get"]>>; },
    async set(key, value) {
      if (key === "conversation:session") { entered(); await blocked; }
      values.set(key, value);
    },
    async remove(key) { values.delete(key); },
  };
  const store = createConversationStore(storage, "/a");
  const revision = await store.revision!("session");
  const write = store.setIfRevision!({ sessionID: "session", sessionId: "old", revision, valid: () => true });
  await writing;
  await noteConnection(storage, "removed");
  release();
  await write;
  expect(await store.get("session")).toBeUndefined();
});

test("accepts legacy IDs and rejects bindings from another directory", async () => {
  const values = new Map<string, unknown>();
  const storage: PluginContext["storage"] = {
    async get(key) { return values.get(key) as Awaited<ReturnType<PluginContext["storage"]["get"]>>; },
    async set(key, value) { values.set(key, value); },
    async remove(key) { values.delete(key); },
  };
  const a = createConversationStore(storage, "/a");
  const b = createConversationStore(storage, "/b");
  values.set("conversation:session", "legacy");
  expect(await a.get("session")).toBe("legacy");
  await b.set("session", "new");
  expect(await a.get("session")).toBeUndefined();
  await a.remove("session");
  expect(await b.get("session")).toBe("new");
});
