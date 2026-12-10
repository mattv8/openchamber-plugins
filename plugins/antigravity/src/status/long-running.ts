import type { GuestSessionRecord } from "@openchamber/sdk";

export const LONG_RUNNING_AFTER_MS = 60_000;
export const MAX_ROWS = 8;

export type Seen = ReadonlyMap<string, { name: string; target: string | null; since: number }>;
export type Row = { id: string; title: string; subtitle: string; meta: string; badge?: { label: string } };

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

export function relativeTarget(target: string, projectDirectory: string): string {
  const normalize = (path: string): string => {
    const parts: string[] = [];
    for (const part of path.replaceAll("\\", "/").split("/")) {
      if (part === ".." && parts.length > 0 && parts[parts.length - 1] !== "..") parts.pop();
      else if (part !== "." && part !== "") parts.push(part);
    }
    return `${path.startsWith("/") || path.startsWith("\\") ? "/" : ""}${parts.join("/")}`;
  };
  const normalizedTarget = normalize(target);
  const directory = normalize(projectDirectory).replace(/\/+$/, "");
  const prefix = `${directory}/`;
  return normalizedTarget.startsWith(prefix) && normalizedTarget.length > prefix.length
    ? normalizedTarget.slice(prefix.length).replaceAll("/", target.includes("\\") ? "\\" : "/")
    : target;
}

export function rows(seen: Seen, sessions: GuestSessionRecord[], now: number, projectDirectory: string): { rows: Row[]; hidden: number } {
  const held = sessions.flatMap(session => {
    const observation = seen.get(session.id);
    const tool = session.tool;
    if (!observation || !tool || session.activity !== "running" || session.archivedAt !== null ||
      observation.name !== tool.name || observation.target !== tool.target ||
      now - observation.since < LONG_RUNNING_AFTER_MS) return [];
    return [{ session, observation }];
  });
  const parentsWithHeldChildren = new Set(held.flatMap(({ session }) => session.parentId ? [session.parentId] : []));
  const visible = held
    .filter(({ session, observation }) => observation.name !== "subagent" || !parentsWithHeldChildren.has(session.id))
    .sort((a, b) => a.observation.since - b.observation.since ||
      (a.session.title || "Untitled session").localeCompare(b.session.title || "Untitled session") ||
      a.session.id.localeCompare(b.session.id));
  return {
    rows: visible.slice(0, MAX_ROWS).map(({ session, observation }) => ({
      id: session.id,
      title: session.title || "Untitled session",
      subtitle: observation.target ? `${observation.name} · ${relativeTarget(observation.target, projectDirectory)}` : observation.name,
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
