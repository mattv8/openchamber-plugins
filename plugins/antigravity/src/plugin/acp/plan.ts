import type { PlanEntry } from "../types.js";

const MAX_ENTRIES = 200;
const MAX_CONTENT_LENGTH = 2_000;

export function parsePlan(value: unknown): readonly PlanEntry[] | undefined {
  if (typeof value !== "object" || value === null || !("entries" in value) || !Array.isArray(value.entries) || value.entries.length > MAX_ENTRIES) return undefined;
  const entries: PlanEntry[] = [];
  for (const entry of value.entries) {
    if (typeof entry !== "object" || entry === null || typeof entry.content !== "string"
      || !entry.content.trim() || entry.content.length > MAX_CONTENT_LENGTH
      || (entry.status !== "pending" && entry.status !== "in_progress" && entry.status !== "completed")
      || (entry.priority !== "high" && entry.priority !== "medium" && entry.priority !== "low")) return undefined;
    entries.push({ content: entry.content, status: entry.status, priority: entry.priority });
  }
  return entries;
}
