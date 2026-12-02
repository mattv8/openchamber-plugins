import type { PluginContext } from "./host.js";
import type { ConversationStore } from "./types.js";

const CONVERSATION_PREFIX = "conversation:";

export function createConversationStore(storage: PluginContext["storage"]): ConversationStore {
  return {
    async get(sessionID) {
      const value = await storage.get(CONVERSATION_PREFIX + sessionID);
      return typeof value === "string" && value.length > 0 ? value : undefined;
    },
    async set(sessionID, acpSessionId) {
      await storage.set(CONVERSATION_PREFIX + sessionID, acpSessionId);
    },
    async remove(sessionID) {
      await storage.remove(CONVERSATION_PREFIX + sessionID);
    },
  };
}
