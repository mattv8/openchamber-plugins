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
      !record(reply.native) || !Array.isArray(reply.content) || prior.filter(item => record(item) && item.id === reply.id).length !== 1) return uncertain();
  const steers = saved.steers === undefined ? [] : saved.steers;
  if (!Array.isArray(steers)) return uncertain();
  let cursor = index;
  const segments: Record<string, unknown>[] = [reply];
  const seen = new Set<string>();
  for (const steer of [...steers].reverse()) {
    if (!record(steer) || typeof steer.id !== "string" || !steer.id || typeof steer.text !== "string" || seen.has(steer.id)) return uncertain();
    seen.add(steer.id);
    const user = prior[--cursor];
    if (!record(user) || user.type !== "user" || user.id !== steer.id || typeof user.text !== "string" || digest(user.text) !== steer.text ||
        (user.files !== undefined && (!Array.isArray(user.files) || user.files.length > 0)) ||
        prior.filter(item => record(item) && item.id === steer.id).length !== 1) return uncertain();
    const segment = prior[cursor - 1];
    if (record(segment) && segment.type === "assistant" && segment.rawFinish === "steered") {
      if (!isLocalReply(segment) || segment.finish !== "stop" || segment.error || typeof segment.id !== "string" || !Array.isArray(segment.content) ||
          (record(segment.native) && segment.native.turnMarker !== undefined) ||
          prior.filter(item => record(item) && item.id === segment.id).length !== 1) return uncertain();
      segments.unshift(segment);
      cursor--;
    }
  }
  if (digest(prior.slice(0, cursor)) !== saved.prefix) return uncertain();
  const text = segments.flatMap(segment => (segment.content as unknown[]).flatMap(part => record(part) && part.type === "text" ? [part.text] : [])).join("");
  if (reply.native.replyDigest !== digest(text)) return uncertain();
  const gap = prior.slice(index + 1);
  if (gap.some(isLocalReply)) return uncertain();
  return gap;
}
