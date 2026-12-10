import type { GuestSessionRecord } from "@openchamber/sdk";

export const LONG_RUNNING_AFTER_MS = 60_000;
export const MAX_ROWS = 8;
const UNTITLED = "Untitled session";
const TOOL_LABELS: Readonly<Record<string, string>> = {
  antigravity_read: "Read", antigravity_edit: "Edit", antigravity_delete: "Delete",
  antigravity_move: "Move", antigravity_search: "Search", antigravity_execute: "Shell",
  antigravity_think: "Think", antigravity_fetch: "Fetch", antigravity_switch_mode: "Switch Mode",
  antigravity_other: "Tool", read: "Read File", write: "Write File", edit: "Edit File",
  patch: "Apply Patch", apply_patch: "Apply Patch", execute: "Script", shell: "Shell", bash: "Shell",
  grep: "Search Files", glob: "Find Files", subagent: "Agent Task", task: "Agent Task",
  webfetch: "Fetch URL", websearch: "Web Search", codesearch: "Code Search", skill: "Load Skill",
  question: "Question", todowrite: "Tasks",
};

export type Seen = ReadonlyMap<string, { name: string; target: string | null; since: number }>;
export type Row = { id: string; title: string; subtitle: string; meta: string; badge?: { label: string } };

function toolLabel(name: string): string {
  return Object.hasOwn(TOOL_LABELS, name) ? TOOL_LABELS[name]! : name;
}

export function observe(seen: Seen, sessions: GuestSessionRecord[], now: number): Seen {
  const next = new Map<string, { name: string; target: string | null; since: number }>();
  for (const session of sessions) {
    const tool = session.tool;
    if (session.activity !== "running" || !tool || session.archivedAt !== null) continue;
    const previous = seen.get(session.id);
    const since = previous && previous.name === tool.name && previous.target === tool.target ? previous.since : now;
    next.set(session.id, { name: tool.name, target: tool.target, since });
  }
  return next;
}

export function elapsed(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  const hours = Math.floor(minutes / 60);
  if (hours === 0) return `${minutes} min+`;
  const remainder = minutes % 60;
  return remainder === 0 ? `${hours} h+` : `${hours} h ${remainder} min+`;
}

export function rows(seen: Seen, sessions: GuestSessionRecord[], now: number): { rows: Row[]; hidden: number } {
  const held = sessions.flatMap(session => {
    const observation = seen.get(session.id);
    const tool = session.tool;
    if (!observation || !tool || session.activity !== "running" || session.archivedAt !== null ||
      observation.name !== tool.name || observation.target !== tool.target ||
      now - observation.since < LONG_RUNNING_AFTER_MS) return [];
    return [{ session, observation }];
  });
  const parentById = new Map(sessions.map(session => [session.id, session.parentId]));
  const ancestors = new Set<string>();
  for (const { session } of held) {
    const visited = new Set([session.id]);
    let parent = session.parentId;
    while (parent && !visited.has(parent)) {
      visited.add(parent);
      ancestors.add(parent);
      parent = parentById.get(parent) ?? null;
    }
  }
  const visible = held
    .filter(({ session, observation }) => !["subagent", "task"].includes(observation.name) || !ancestors.has(session.id))
    .sort((a, b) => a.observation.since - b.observation.since ||
      (a.session.title || UNTITLED).localeCompare(b.session.title || UNTITLED) ||
      a.session.id.localeCompare(b.session.id));
  return {
    rows: visible.slice(0, MAX_ROWS).map(({ session, observation }) => ({
      id: session.id,
      title: session.title || UNTITLED,
      subtitle: observation.target ? `${toolLabel(observation.name)} · ${observation.target}` : toolLabel(observation.name),
      meta: elapsed(now - observation.since),
      ...(session.parentId ? { badge: { label: "Subagent" } } : {}),
    })),
    hidden: Math.max(0, visible.length - MAX_ROWS),
  };
}

export function sameRows(a: Row[], b: Row[]): boolean {
  return a.length === b.length && a.every((row, index) => {
    const other = b[index];
    return other !== undefined && row.id === other.id && row.title === other.title &&
      row.subtitle === other.subtitle && row.meta === other.meta && row.badge?.label === other.badge?.label;
  });
}
