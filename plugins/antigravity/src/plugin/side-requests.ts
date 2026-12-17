import type { Entry } from "./continuity/history.js";

const TITLE_LIMIT = 60;
const SUMMARY_MESSAGE_LIMIT = 40;
const SUMMARY_TEXT_LIMIT = 500;
const EARLIER_SUMMARY_LIMIT = 4000;
const FALLBACK_TITLE = "Untitled session";
const SUMMARY_INTRO = "Antigravity continues from this summary of the visible messages.";
export const LOCAL_SUMMARY_KEY = "antigravitySummary";
export const LOCAL_SUMMARY_VERSION = 1;
const TITLE_ELLIPSIS = "…";

type Message = { readonly role: string; readonly content: unknown };

function textOf(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content.flatMap((part: unknown) => {
    if (typeof part !== "object" || part === null || !("text" in part) || typeof part.text !== "string") return [];
    return [part.text];
  }).join(" ");
}

function truncate(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const prefix = text.slice(0, limit);
  const boundary = prefix.lastIndexOf(" ");
  return boundary > 0 ? prefix.slice(0, boundary) : prefix;
}

function blockContent(text: string, tag: string): string | undefined {
  const open = `<${tag}>`;
  const start = text.indexOf(open);
  if (start < 0) return undefined;
  const contentStart = start + open.length;
  const end = text.indexOf(`</${tag}>`, contentStart);
  return text.slice(contentStart, end < 0 ? undefined : end);
}

function firstNonemptyLine(text: string): string {
  let result = "";
  let space = false;
  for (const character of text) {
    if (character === "\n" && result) break;
    if (/\s/.test(character)) {
      if (result) space = true;
      continue;
    }
    if (space) result += " ";
    result += character;
    space = false;
    if (result.length > TITLE_LIMIT) break;
  }
  return result;
}

function stripLeadingRole(text: string): string {
  let index = 0;
  while (index < text.length && /\s/.test(text[index] ?? "")) index++;
  let end = index;
  while (end < text.length && /[A-Za-z]/.test(text[end] ?? "")) end++;
  return end > index && text[end] === ":" ? text.slice(end + 1) : text;
}

export function localTitle(messages: readonly Message[], submitted?: string): string {
  const user = messages.find((message) => message.role === "user");
  let source = submitted?.trim() ? submitted : textOf(user?.content);
  if (!submitted?.trim()) {
    const message = blockContent(source, "message");
    const conversation = message === undefined ? blockContent(source, "conversation") : undefined;
    source = message ?? conversation ?? source;
    if (conversation !== undefined) source = stripLeadingRole(source);
  }
  const firstLine = firstNonemptyLine(source);
  if (firstLine.length <= TITLE_LIMIT) return firstLine || FALLBACK_TITLE;
  return `${truncate(firstLine, TITLE_LIMIT - TITLE_ELLIPSIS.length)}${TITLE_ELLIPSIS}`;
}

export function localCompactionSummary(entries: readonly Entry[]): string {
  const earlier = entries.find((entry) => entry.role === "summary");
  const lines = entries.filter((entry) => entry.role === "user" || entry.role === "assistant")
    .flatMap((entry) => {
      const text = entry.text.replace(/\s+/g, " ").trim();
      return text ? [`${entry.role === "user" ? "User" : "Assistant"}: ${truncate(text, SUMMARY_TEXT_LIMIT)}`] : [];
    });
  return [SUMMARY_INTRO, ...(earlier ? [`Earlier summary: ${truncate(earlier.text, EARLIER_SUMMARY_LIMIT)}`] : []), ...lines.slice(-SUMMARY_MESSAGE_LIMIT)].join("\n");
}
