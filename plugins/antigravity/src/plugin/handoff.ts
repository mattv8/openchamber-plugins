import type { Message } from "./host.js";
import { PROVIDER_ID } from "./catalog.js";
import { storedList } from "./user-input.js";

type Part = Message["content"][number];

function json(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    try { return String(value); } catch { return "[unserializable]"; }
  }
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
}

function contentText(value: unknown): string {
  if (!Array.isArray(value)) return json(value);
  return value.map((item: unknown) => {
    const entry = record(item);
    return entry.type === "text" && typeof entry.text === "string" ? entry.text : json(item);
  }).join("\n");
}

function resultText(result: unknown): string {
  const data = record(result);
  if (data.type === "content") return contentText(data.value);
  if (data.type === "error") {
    const value = record(data.value);
    const message = record(value.error).message;
    const content = Array.isArray(value.content) && value.content.length ? contentText(value.content) : "";
    return [typeof message === "string" ? message : json(data.value), content].filter(Boolean).join("\n");
  }
  return typeof data.value === "string" ? data.value : json(data.value);
}

function hosted(part: Part): boolean {
  return part != null && part.providerExecuted === true && typeof part.name === "string"
    && (part.type === "tool-call" || part.type === "tool-result");
}

function knownName(part: Part): boolean {
  return part.name?.startsWith("antigravity_") === true || (part.name === "todowrite" && part.id?.startsWith("antigravity-plan-") === true);
}

export async function handoff(messages: Message[], read: () => Promise<unknown>): Promise<Message[]> {
  const origins = new Set<string>();
  const needsOrigin = messages.some(message => message?.role === "assistant" && message.id
    && message.metadata?.acpBackend === undefined && Array.isArray(message.content)
    && message.content.some(part => hosted(part) && !knownName(part)));
  if (needsOrigin) {
    for (const item of storedList(await read()) ?? []) {
      const reply = record(item);
      if (reply.type === "assistant" && typeof reply.id === "string" && record(reply.model).providerID === PROVIDER_ID) origins.add(reply.id);
    }
  }
  return replaceToolRunsWithText(messages, origins);
}

function textPart(result: Part, call?: Part): Part {
  const input = call?.input;
  const serialized = input === undefined ? "{}" : json(input);
  const suffix = serialized === "{}" ? "" : ` (${serialized})`;
  const status = record(result.result).type === "error" ? "failed" : "result";
  const cache = call?.cache ?? result.cache;
  return { type: "text", text: `Antigravity tool ${result.name}${suffix} ${status}:\n${resultText(result.result)}`, ...(cache === undefined ? {} : { cache }) };
}

export function replaceToolRunsWithText(messages: Message[], origins: ReadonlySet<string> = new Set()): Message[] {
  let changed = false;
  const rewritten: Message[] = [];
  for (const message of messages) {
    const backend = message?.metadata?.acpBackend;
    const antigravity = backend === PROVIDER_ID || (backend === undefined && !!message?.id && origins.has(message.id));
    const isTool = (part: Part) => hosted(part) && (antigravity || knownName(part));
    if (message?.role !== "assistant" || !Array.isArray(message.content) || !message.content.some(isTool)) {
      rewritten.push(message);
      continue;
    }
    changed = true;
    const results = new Map<string, { indices: number[]; next: number }>();
    message.content.forEach((part, index) => {
      if (isTool(part) && part.type === "tool-result" && part.id !== undefined) {
        const queue = results.get(part.id) ?? { indices: [], next: 0 };
        queue.indices.push(index);
        results.set(part.id, queue);
      }
    });
    const pairs = new Map<number, number>();
    const consumed = new Set<number>();
    message.content.forEach((part, index) => {
      if (!isTool(part) || part.type !== "tool-call" || part.id === undefined) return;
      const queue = results.get(part.id);
      const resultIndex = queue?.indices[queue.next];
      if (queue && resultIndex !== undefined) {
        queue.next += 1;
        pairs.set(index, resultIndex);
        consumed.add(resultIndex);
      }
    });
    const content: Part[] = [];
    message.content.forEach((part, index) => {
      if (!isTool(part)) { content.push(part); return; }
      if (part.type === "tool-call") {
        const resultIndex = pairs.get(index);
        const result = resultIndex === undefined ? undefined : message.content[resultIndex];
        if (result) content.push(textPart(result, part));
      } else if (!consumed.has(index)) {
        content.push(textPart(part));
      }
    });
    if (content.length) rewritten.push({ ...message, content });
  }
  return changed ? rewritten : messages;
}
