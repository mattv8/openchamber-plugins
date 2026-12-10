import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { GuestSessionRecord } from "@openchamber/sdk";
import { elapsed, observe, rows, sameRows, type Row, type Seen } from "../src/status/long-running.js";

function session(id: string, changes: Partial<GuestSessionRecord> = {}): GuestSessionRecord {
  return {
    id, title: id, projectId: "project", directory: "/project", parentId: null,
    createdAt: 0, updatedAt: 0, archivedAt: null, worktree: null,
    activity: "running", outcome: null, items: [], tool: { name: "read", target: "/project/file" },
    ...changes,
  };
}

test("crosses the threshold and retains the original observation time", () => {
  const sessions = [session("a")];
  const seen = observe(observe(new Map(), sessions, 0), sessions, 59_999);
  expect(rows(seen, sessions, 59_999).rows).toEqual([]);
  expect(rows(seen, sessions, 60_000).rows).toEqual([
    { id: "a", title: "a", subtitle: "Read File · /project/file", meta: "1 min+" },
  ]);
});

test("resets when the tool, target, activity, archive state or presence changes", () => {
  const original = session("a");
  const seen = observe(new Map(), [original], 0);
  for (const changed of [
    session("a", { tool: { name: "shell", target: "/project/file" } }),
    session("a", { tool: { name: "read", target: "/project/other" } }),
  ]) {
    expect(rows(observe(seen, [changed], 30_000), [changed], 60_000).rows).toEqual([]);
  }
  for (const changes of [
    { activity: "waiting-permission" }, { activity: "waiting-question" }, { activity: "idle" },
    { archivedAt: 1 }, { tool: null },
  ] satisfies Partial<GuestSessionRecord>[]) {
    const changed = session("a", changes);
    const cleared = observe(seen, [changed], 30_000);
    expect(cleared.size).toBe(0);
    expect(rows(observe(cleared, [original], 40_000), [original], 60_000).rows).toEqual([]);
  }
  expect(observe(seen, [], 30_000).size).toBe(0);
});

test("hides a subagent parent only while a child is held", () => {
  const parent = session("parent", { tool: { name: "subagent", target: null } });
  const child = session("child", { parentId: "parent" });
  const sessions = [parent, child];
  const seen: Seen = new Map([
    ["parent", { name: "subagent", target: null, since: 0 }],
    ["child", { name: "read", target: "/project/file", since: 30_000 }],
  ]);
  expect(rows(seen, sessions, 60_000).rows.map(row => row.id)).toEqual(["parent"]);
  expect(rows(seen, sessions, 90_000).rows).toEqual([
    { id: "child", title: "child", subtitle: "Read File · /project/file", meta: "1 min+", badge: { label: "Subagent" } },
  ]);
});

test("hides subagent and task ancestors across an unheld intermediate session", () => {
  for (const name of ["subagent", "task"]) {
    const sessions = [
      session("top", { tool: { name, target: null } }),
      session("middle", { parentId: "top" }),
      session("child", { parentId: "middle" }),
    ];
    const seen = observe(observe(new Map(), [sessions[0]!, sessions[2]!], 0), sessions, 30_000);
    expect(rows(seen, sessions, 60_000).rows.map(row => row.id)).toEqual(["child"]);
  }
});

test("keeps non-subagent ancestors and terminates on cycles", () => {
  const sessions = [
    session("parent", { parentId: "child", tool: { name: "shell", target: null } }),
    session("child", { parentId: "parent" }),
  ];
  expect(rows(observe(new Map(), sessions, 0), sessions, 60_000).rows.map(row => row.id)).toEqual(["child", "parent"]);
});

test("uses manifest display names and preserves unknown tool names", () => {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
    openchamber: { contributes: { tools: { match: string; name: string }[] } };
  };
  const labels = [
    ...manifest.openchamber.contributes.tools.map(rule => [rule.match, rule.name]),
    ["read", "Read File"], ["write", "Write File"], ["edit", "Edit File"],
    ["patch", "Apply Patch"], ["apply_patch", "Apply Patch"], ["execute", "Script"],
    ["shell", "Shell"], ["bash", "Shell"], ["grep", "Search Files"], ["glob", "Find Files"],
    ["subagent", "Agent Task"], ["task", "Agent Task"], ["webfetch", "Fetch URL"],
    ["websearch", "Web Search"], ["codesearch", "Code Search"], ["skill", "Load Skill"],
    ["question", "Question"], ["todowrite", "Tasks"], ["mcp_custom", "mcp_custom"], ["constructor", "constructor"],
  ];
  for (const [name, label] of labels) {
    const sessions = [session("a", { tool: { name: name!, target: "file" } })];
    expect(rows(observe(new Map(), sessions, 0), sessions, 60_000).rows[0]?.subtitle).toBe(`${label} · file`);
  }
});

test("sorts by elapsed, title and id, then caps rows and counts overflow", () => {
  const sessions = Array.from({ length: 10 }, (_, i) => session(String(i), { title: i === 9 ? "" : "Same" }));
  const seen: Seen = new Map(sessions.map(s => [s.id, { name: "read", target: "/project/file", since: s.id === "9" ? 0 : 1 }]));
  const result = rows(seen, sessions, 120_000);
  expect(result.rows.map(row => row.id)).toEqual(["9", "0", "1", "2", "3", "4", "5", "6"]);
  expect(result.rows[0]?.title).toBe("Untitled session");
  expect(result.hidden).toBe(2);
});

test("formats elapsed whole minutes", () => {
  expect([60_000, 59 * 60_000, 60 * 60_000, 65 * 60_000, 120 * 60_000].map(elapsed))
    .toEqual(["1 min+", "59 min+", "1 h+", "1 h 5 min+", "2 h+"]);
});

test("compares every visible row field and order", () => {
  const row: Row = { id: "a", title: "Title", subtitle: "read", meta: "1 min+", badge: { label: "Subagent" } };
  expect(sameRows([row], [{ ...row, badge: { label: "Subagent" } }])).toBe(true);
  for (const changed of [
    { ...row, id: "b" }, { ...row, title: "Other" }, { ...row, subtitle: "shell" },
    { ...row, meta: "2 min+" }, { ...row, badge: { label: "Other" } },
    { id: "a", title: "Title", subtitle: "read", meta: "1 min+" },
  ]) expect(sameRows([row], [changed])).toBe(false);
  expect(sameRows([row, { ...row, id: "b" }], [{ ...row, id: "b" }, row])).toBe(false);
  expect(sameRows([row], [])).toBe(false);
});
