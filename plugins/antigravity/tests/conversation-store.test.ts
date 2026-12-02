import { expect, test } from "bun:test";
import { createConversationStore } from "../src/plugin/conversation-store.js";
import type { PluginContext } from "../src/plugin/host.js";

test("stores, reads and removes conversation IDs under the session prefix", async () => {
  const values = new Map<string, unknown>();
  const storage: PluginContext["storage"] = {
    async get(key) { return values.get(key) as Awaited<ReturnType<PluginContext["storage"]["get"]>>; },
    async set(key, value) { values.set(key, value); },
    async remove(key) { values.delete(key); },
  };
  const store = createConversationStore(storage);
  await store.set("session", "acp");
  expect(values.get("conversation:session")).toBe("acp");
  expect(await store.get("session")).toBe("acp");
  for (const value of ["", 42, null, {}, []]) {
    values.set("conversation:session", value);
    expect(await store.get("session")).toBeUndefined();
  }
  await store.remove("session");
  expect(values.has("conversation:session")).toBe(false);
});
