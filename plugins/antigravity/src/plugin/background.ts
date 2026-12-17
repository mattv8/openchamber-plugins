import { storedList, type RequestMessage } from "./user-input.js";
import { SECRET } from "./continuity/history.js";

export interface BackgroundDelivery {
  readonly ids: readonly string[];
  readonly resource: string;
  claim(): boolean;
}

interface DeliveryRecord {
  readonly id: string;
  readonly text: string;
  readonly metadata: Record<string, unknown>;
}

type Authority = (mode: "verify" | "claim", records: readonly DeliveryRecord[]) => readonly string[];
const AUTHORITY = Symbol.for("@opencode/plugin/background-delivery");
const SOURCES = new Set(["subagent", "shell", "codemode"]);

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function visibleResult(item: DeliveryRecord) {
  const { source, state, shellID, jobID } = item.metadata;
  // The host verifies the job's identity. Its command and output may contain private data.
  if (source !== "subagent") {
    return { id: item.id, metadata: { source, state, shellID, jobID }, text: "[Output withheld. Check the original job for details.]" };
  }
  return SECRET.test(item.text) ? { ...item, text: "[Output withheld: may contain sensitive information.]" } : item;
}

export function backgroundDelivery(messages: readonly RequestMessage[], storedRecords: unknown, event: unknown): BackgroundDelivery | undefined {
  const authority: unknown = object(event) ? Reflect.get(event, AUTHORITY) : undefined;
  const stored = storedList(storedRecords);
  if (typeof authority !== "function" || !stored) return;
  const records = new Map<string, { value: Record<string, unknown>; index: number }>();
  for (const [index, value] of stored.entries()) {
    if (!object(value) || typeof value.id !== "string" || !value.id) continue;
    if (records.has(value.id)) return;
    records.set(value.id, { value, index });
  }
  const counts = new Map<string, number>();
  for (const message of messages) if (message.id) counts.set(message.id, (counts.get(message.id) ?? 0) + 1);
  let start = messages.length;
  while (start && messages[start - 1]?.role !== "assistant") start--;
  const candidates: DeliveryRecord[] = [];
  for (const message of messages.slice(start)) {
    if (message.role !== "user" || !message.id) continue;
    const storedRecord = records.get(message.id);
    const value = storedRecord?.value;
    if (!storedRecord || !value || value.type !== "synthetic" || !object(value.metadata)
      || typeof value.metadata.source !== "string" || !SOURCES.has(value.metadata.source)) continue;
    if (counts.get(message.id) !== 1) return;
    if (value.hidden === true || value.synthetic === true || value.metadata.hidden === true || value.metadata.synthetic === true
      || typeof value.text !== "string" || !value.text) continue;
    if (!Array.isArray(message.content) || message.content.length !== 1) continue;
    const part = message.content[0];
    if (!object(part) || part.type !== "text" || part.text !== value.text || part.hidden === true || part.synthetic === true
      || (object(part.metadata) && (part.metadata.hidden === true || part.metadata.synthetic === true))) continue;
    candidates.push({ id: message.id, text: value.text, metadata: value.metadata });
  }
  if (!candidates.length) return;
  try {
    const authorize = authority as Authority;
    const verified = authorize("verify", candidates);
    if (!Array.isArray(verified) || new Set(verified).size !== verified.length
      || verified.some((id) => !candidates.some((candidate) => candidate.id === id))) return;
    const accepted = candidates.filter((candidate) => verified.includes(candidate.id));
    if (!accepted.length) return;
    let lastIndex = -1;
    for (const candidate of accepted) {
      const index = records.get(candidate.id)!.index;
      if (index <= lastIndex) return;
      lastIndex = index;
    }
    const ids = accepted.map((candidate) => candidate.id);
    const resource = JSON.stringify({ results: accepted.map(visibleResult) });
    return {
      ids,
      resource,
      claim() {
        try {
          const claimed = authorize("claim", accepted);
          return Array.isArray(claimed) && claimed.length === ids.length && claimed.every((id, index) => id === ids[index]);
        } catch {
          return false;
        }
      },
    };
  } catch {
    return;
  }
}
