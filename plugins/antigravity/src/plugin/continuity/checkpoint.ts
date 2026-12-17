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

export class ConversationLost extends Error {
  constructor() {
    super("Antigravity could not verify this conversation. Start a new session and include the context it needs.");
  }
}

export function uncertain(): never {
  throw new Error("Antigravity could not verify this conversation. Start a new session and include the context it needs.");
}

function validGap(gap: readonly unknown[]): boolean {
  return !gap.some(item => isLocalReply(item) && record(item) &&
    ((record(item.native) && item.native.turnMarker !== undefined) || (item.error === undefined && item.rawFinish !== "no_user_input")));
}

export function selectGap(binding: Binding, saved: unknown, prior: readonly unknown[], held?: string): readonly unknown[] | undefined {
  if (!record(saved) || saved.version !== 1 || saved.binding !== digest(binding) || typeof saved.marker !== "string" || !saved.marker) return undefined;
  const index = prior.findIndex(item => record(item) && record(item.native) && item.native.turnMarker === saved.marker);
  if (index < 0) {
    if (held === undefined || held !== saved.marker || (saved.steers !== undefined && (!Array.isArray(saved.steers) || saved.steers.length))) return undefined;
    const interrupted = prior.findIndex((item, i) => record(item) && isLocalReply(item) &&
      (!record(item.native) || item.native.turnMarker === undefined) && (item.error !== undefined || item.finish !== "stop") &&
      digest(prior.slice(0, i)) === saved.prefix);
    if (interrupted < 0) return undefined;
    const gap = prior.slice(interrupted + 1);
    return validGap(gap) ? gap : undefined;
  }
  const reply = prior[index];
  if (!record(reply) || !isLocalReply(reply) || typeof reply.id !== "string" || reply.error || reply.finish !== "stop" ||
      !record(reply.native) || !Array.isArray(reply.content) || prior.filter(item => record(item) && item.id === reply.id).length !== 1) return undefined;
  const steers = saved.steers === undefined ? [] : saved.steers;
  if (!Array.isArray(steers)) return undefined;
  let cursor = index;
  const segments: Record<string, unknown>[] = [reply];
  const seen = new Set<string>();
  for (const steer of [...steers].reverse()) {
    if (!record(steer) || typeof steer.id !== "string" || !steer.id || typeof steer.text !== "string" || seen.has(steer.id)) return undefined;
    seen.add(steer.id);
    const user = prior[--cursor];
    if (!record(user) || user.type !== "user" || user.id !== steer.id || typeof user.text !== "string" || digest(user.text) !== steer.text ||
        (user.files !== undefined && (!Array.isArray(user.files) || user.files.length > 0)) ||
        prior.filter(item => record(item) && item.id === steer.id).length !== 1) return undefined;
    const segment = prior[cursor - 1];
    if (record(segment) && segment.type === "assistant" && segment.rawFinish === "steered") {
      if (!isLocalReply(segment) || segment.finish !== "stop" || segment.error || typeof segment.id !== "string" || !Array.isArray(segment.content) ||
          (record(segment.native) && segment.native.turnMarker !== undefined) ||
          prior.filter(item => record(item) && item.id === segment.id).length !== 1) return undefined;
      segments.unshift(segment);
      cursor--;
    }
  }
  if (digest(prior.slice(0, cursor)) !== saved.prefix) return undefined;
  const text = segments.flatMap(segment => (segment.content as unknown[]).flatMap(part => record(part) && part.type === "text" ? [part.text] : [])).join("");
  if (reply.native.replyDigest !== digest(text)) return undefined;
  const gap = prior.slice(index + 1);
  return validGap(gap) ? gap : undefined;
}
