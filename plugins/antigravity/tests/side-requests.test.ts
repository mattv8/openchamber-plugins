import { expect, test } from "bun:test";
import { LOCAL_SUMMARY_KEY, LOCAL_SUMMARY_VERSION, localCompactionSummary, localTitle } from "../src/plugin/side-requests.js";
import { historyEntries, historyResource } from "../src/plugin/continuity/history.js";
import { PROVIDER_ID } from "../src/plugin/catalog.js";

test("title and summary use visible local message text", () => {
  const messages = [{ role: "user", content: [{ type: "text", text: "First   line\nnext" }] }, { role: "assistant", content: [{ type: "text", text: "Reply" }] }];
  expect(localTitle(messages)).toBe("First line");
  expect(localTitle([])).toBe("Untitled session");
  expect(localCompactionSummary([{ role: "user", text: "First   line\nnext" }, { role: "assistant", text: "Reply" }])).toContain("User: First line next\nAssistant: Reply");
  expect(localCompactionSummary([{ role: "user", text: "" }])).not.toContain("User:");
});

test("titles obey line and length limits", () => {
  const title = (text: string): string => localTitle([{ role: "user", content: [{ type: "text", text }] }]);
  expect(title(" \t ")).toBe("Untitled session");
  expect(title("first line\nsecond line")).toBe("first line");
  expect(title(`${"a".repeat(50)} ${"b".repeat(20)}`)).toBe(`${"a".repeat(50)}…`);
  expect(title("x".repeat(70))).toBe(`${"x".repeat(59)}…`);
});

test("summary keeps the last 40 messages in order, skips empty text and truncates", () => {
  const messages = Array.from({ length: 42 }, (_, i) => ({ role: (i % 2 ? "assistant" : "user") as "assistant" | "user", text: `item-${i}` }));
  const summary = localCompactionSummary([{ role: "summary", text: "earlier" }, ...messages, { role: "tool", text: "ignored" }]);
  expect(summary).not.toContain("item-0\n");
  expect(summary).not.toContain("item-1\n");
  expect(summary.split("\n").slice(1)).toEqual(["Earlier summary: earlier", ...messages.slice(-40).map((message) => `${message.role === "user" ? "User" : "Assistant"}: ${message.text}`)]);
  expect(localCompactionSummary([{ role: "summary", text: "s".repeat(4100) }, { role: "user", text: "x".repeat(600) }, { role: "assistant", text: "" }]).split("\n")).toEqual([
    "Antigravity continues from this summary of the visible messages.",
    `Earlier summary: ${"s".repeat(4000)}`,
    `User: ${"x".repeat(500)}`,
  ]);
});

test("compaction round trip carries only verified visible conversation", () => {
  const checkpoint = (summary: string, recent = "") => `<conversation-checkpoint>\n<summary>\n${summary}\n</summary>\n${recent}</conversation-checkpoint>`;
  const text = (id: string, role: string, value: string) => ({ id, role, content: [{ type: "text", text: value }] });
  const records = [
    { id: "c", type: "compaction", status: "completed", summary: "earlier visible", metadata: { recent: "recent marker" } },
    { id: "u", type: "user", text: "visible user" },
    { id: "a", type: "assistant", content: [{ type: "reasoning", text: "private reasoning" }, { type: "text", text: "visible reply" }] },
    { id: "s", type: "synthetic", text: "synthetic marker" },
    { id: "k", type: "skill", text: "skill marker" },
    { id: "sh", type: "shell", text: "shell marker" },
  ];
  const messages = [text("c", "user", checkpoint("earlier visible", "<recent-context>recent marker</recent-context>\n")), text("u", "user", "visible user"),
    { id: "a", role: "assistant", content: [{ type: "reasoning", text: "private reasoning" }, { type: "text", text: "visible reply" }] },
    text("s", "user", "synthetic marker"), text("k", "user", "skill marker"), text("sh", "user", "shell marker")];
  const summary = localCompactionSummary(historyEntries(records, messages).entries);
  const result = historyResource([{ id: "new", type: "compaction", status: "completed", summary, metadata: { [LOCAL_SUMMARY_KEY]: LOCAL_SUMMARY_VERSION }, model: { providerID: PROVIDER_ID } }], [text("new", "user", checkpoint(summary))], 10000);
  for (const visible of ["visible user", "visible reply", "earlier visible"]) expect(result.resource).toContain(visible);
  for (const excluded of ["private reasoning", "synthetic marker", "skill marker", "shell marker", "recent marker"]) expect(result.resource).not.toContain(excluded);
});

test("title unwraps generated prompts and prefers submitted text", () => {
  const messages = (text: string) => [{ role: "user", content: [{ text }] }];
  expect(localTitle(messages("wrapper"), " actual title ")).toBe("actual title");
  expect(localTitle(messages("Here is the first message of the conversation:\n<message>\nHello there\n</message>\nextra"))).toBe("Hello there");
  expect(localTitle(messages("<message>\nUnterminated title"))).toBe("Unterminated title");
  expect(localTitle(messages("Here is the conversation so far:\n<conversation>\nUser: Hi there\nAssistant: Hi\n</conversation>"))).toBe("Hi there");
  expect(localTitle(messages("\n\nFirst nonempty\nsecond"))).toBe("First nonempty");
  expect(localTitle(messages("x".repeat(60)))).toBe("x".repeat(60));
});
