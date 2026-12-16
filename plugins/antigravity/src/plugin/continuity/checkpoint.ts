import { createHash, randomUUID } from "node:crypto";
import { PROVIDER_ID } from "../catalog.js";

export interface Binding {
  directory: string;
  sessionID: string;
  sessionId: string;
  generation: string | undefined;
}

export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function checkpoint(binding: Binding, prefix: readonly unknown[], marker: string = randomUUID()) {
  return { version: 1, binding: digest(binding), prefix: digest(prefix), marker };
}

export function isLocalReply(value: unknown): boolean {
  return record(value) && value.type === "assistant" && record(value.model) && value.model.providerID === PROVIDER_ID;
}

export function uncertain(): never {
  throw new Error("Antigravity could not verify this conversation. Start a new session and include the context it needs.");
}

// A reservation is confirmed only by its unique, durably completed assistant message.
export function selectGap(binding: Binding, saved: unknown, prior: readonly unknown[]): readonly unknown[] {
  if (!record(saved) || saved.version !== 1 || saved.binding !== digest(binding) || typeof saved.marker !== "string" || !saved.marker) return uncertain();
  const index = prior.findIndex(item => record(item) && record(item.native) && item.native.turnMarker === saved.marker);
  const reply = prior[index];
  if (!record(reply) || !isLocalReply(reply) || typeof reply.id !== "string" || reply.error || reply.finish !== "stop" ||
      !record(reply.native) || !Array.isArray(reply.content) || digest(prior.slice(0, index)) !== saved.prefix) return uncertain();
  const text = reply.content.flatMap((part: unknown) => record(part) && part.type === "text" ? [part.text] : []).join("");
  if (reply.native.replyDigest !== digest(text)) return uncertain();
  const gap = prior.slice(index + 1);
  if (gap.some(isLocalReply)) return uncertain();
  return gap;
}
