import type { PluginContext } from "./host.js";
import { randomUUID } from "node:crypto";
import type { ConversationStore } from "./types.js";

const CONVERSATION_PREFIX = "conversation:";
const GENERATION = "conversationGeneration";
const lockKey = Symbol.for("openchamber.antigravity.conversation-storage-lock");
const invalidationKey = Symbol.for("openchamber.antigravity.conversation-invalidation");
const invalidationVersionKey = Symbol.for("openchamber.antigravity.conversation-invalidation-version");
const pendingChangesKey = Symbol.for("openchamber.antigravity.conversation-pending-changes");
const shared = globalThis as typeof globalThis & { [lockKey]?: Map<string, Promise<void>>; [invalidationKey]?: Promise<void>; [invalidationVersionKey]?: number; [pendingChangesKey]?: { active: number; invalidating: number } };

export function accountInvalidationVersion(): number {
  return shared[invalidationVersionKey] ?? 0;
}

export function accountChangePending(generation: string | undefined): boolean {
  const pending = shared[pendingChangesKey];
  if (!pending) return false;
  if (pending.invalidating) return true;
  if (!pending.active || generation === undefined) return false;
  try {
    const value: unknown = JSON.parse(generation);
    return typeof value === "string" && value.startsWith("removed:");
  } catch {
    return true;
  }
}

async function readGeneration(storage: PluginContext["storage"]) {
  const value = await storage.get(GENERATION);
  if (shared[invalidationKey]) throw new Error("The Antigravity connection change has not been saved.");
  return value;
}

function serialized<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const queues = shared[lockKey] ??= new Map<string, Promise<void>>();
  const result = (queues.get(key) ?? Promise.resolve()).then(operation);
  const tail = result.then(() => {}, () => {});
  queues.set(key, tail);
  void tail.then(() => { if (queues.get(key) === tail) queues.delete(key); });
  return result;
}

export function noteConnection(storage: PluginContext["storage"], state: "active" | "removed" | "auth-required") {
  if (state !== "active") shared[invalidationVersionKey] = accountInvalidationVersion() + 1;
  const changes = shared[pendingChangesKey] ??= { active: 0, invalidating: 0 };
  const kind = state === "active" ? "active" : "invalidating";
  changes[kind]++;
  const pending = serialized(GENERATION, async () => {
    const generation = await storage.get(GENERATION);
    if (state === "active") {
      if (typeof generation === "string" && generation.startsWith("removed:")) {
        shared[invalidationVersionKey] = accountInvalidationVersion() + 1;
        await storage.set(GENERATION, `active:${randomUUID()}`);
      }
      return;
    }
    if (state === "removed" && typeof generation === "string" && generation.startsWith("removed:")) return;
    await storage.set(GENERATION, `${state}:${randomUUID()}`);
  });
  void pending.then(
    () => { changes[kind]--; },
    () => { changes[kind]--; },
  );
  if (state !== "active") {
    shared[invalidationKey] = pending;
    void pending.then(() => {
      if (shared[invalidationKey] === pending) delete shared[invalidationKey];
    }, () => { /* Keep reuse blocked until a later invalidation succeeds. */ });
  }
  return pending;
}

export async function conversationRevision(store: ConversationStore, sessionID: string): Promise<string | undefined> {
  return store.revision ? store.revision(sessionID) : JSON.stringify(await store.get(sessionID));
}

export function createConversationStore(storage: PluginContext["storage"], directory: string): ConversationStore {
  async function snapshot(sessionID: string) {
    const value = await storage.get(CONVERSATION_PREFIX + sessionID);
    const generation = await readGeneration(storage);
    return { value, generation, revision: JSON.stringify([value, generation]) };
  }
  async function set(sessionID: string, acpSessionId: string, generation: Awaited<ReturnType<PluginContext["storage"]["get"]>>, valid: () => boolean = () => true) {
    if (!valid()) return false;
    await storage.set(CONVERSATION_PREFIX + sessionID, { version: 1, directory, sessionId: acpSessionId, ...(generation ? { generation } : {}) });
    return true;
  }
  return {
    get(sessionID) {
      return serialized(CONVERSATION_PREFIX + sessionID, async () => {
        const value = await storage.get(CONVERSATION_PREFIX + sessionID);
        const generation = await readGeneration(storage);
        if (typeof value === "string") return generation === undefined && value ? value : undefined;
        if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
        return value.version === 1 && value.directory === directory && value.generation === generation && typeof value.sessionId === "string" && value.sessionId.length > 0
          ? value.sessionId
          : undefined;
      });
    },
    set(sessionID, acpSessionId) {
      return serialized(CONVERSATION_PREFIX + sessionID, async () => { await set(sessionID, acpSessionId, await readGeneration(storage)); });
    },
    remove(sessionID) {
      return serialized(CONVERSATION_PREFIX + sessionID, async () => {
        const value = await storage.get(CONVERSATION_PREFIX + sessionID);
        if (value && typeof value === "object" && !Array.isArray(value) && value.directory !== directory) return;
        await storage.remove(CONVERSATION_PREFIX + sessionID);
      });
    },
    revision(sessionID) {
      return snapshot(sessionID).then((value) => value.revision);
    },
    async accountGeneration() {
      return JSON.stringify(await readGeneration(storage));
    },
    removeIfRevision(sessionID, expected) {
      return serialized(CONVERSATION_PREFIX + sessionID, async () => {
        const current = await snapshot(sessionID);
        if (current.revision !== expected) return false;
        const value = current.value;
        if (value && typeof value === "object" && !Array.isArray(value) && value.directory !== directory) return false;
        await storage.remove(CONVERSATION_PREFIX + sessionID);
        return true;
      });
    },
    setIfRevision(input) {
      return serialized(CONVERSATION_PREFIX + input.sessionID, async () => {
        const current = await snapshot(input.sessionID);
        if (current.revision !== input.revision || !input.valid()) return false;
        return set(input.sessionID, input.sessionId, current.generation, input.valid);
      });
    },
    setIfVacant(input) {
      return serialized(CONVERSATION_PREFIX + input.sessionID, async () => {
        let previous: unknown;
        try { previous = JSON.parse(input.revision ?? "null"); } catch { return false; }
        if (!Array.isArray(previous) || previous.length !== 2) return false;
        const value = await storage.get(CONVERSATION_PREFIX + input.sessionID);
        const generation = await readGeneration(storage);
        if (value !== undefined || JSON.stringify(generation ?? null) !== JSON.stringify(previous[1]) || !input.valid()) return false;
        return set(input.sessionID, input.sessionId, generation, input.valid);
      });
    },
  };
}
