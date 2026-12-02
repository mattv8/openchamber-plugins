import { expect, test } from "bun:test";
import { localCompactionSummary, localTitle } from "../src/plugin/side-requests.js";

test("title and summary use visible local message text", () => {
  const messages = [{ role: "user", content: [{ type: "text", text: "First   line\nnext" }] }, { role: "assistant", content: [{ type: "text", text: "Reply" }] }];
  expect(localTitle(messages)).toBe("First line");
  expect(localTitle([])).toBe("Untitled session");
  expect(localCompactionSummary(messages)).toContain("User: First line next\nAssistant: Reply");
  expect(localCompactionSummary([{ role: "user", content: null }])).not.toContain("User:");
});

test("titles obey line and length limits", () => {
  const title = (text: string): string => localTitle([{ role: "user", content: [{ type: "text", text }] }]);
  expect(title(" \t ")).toBe("Untitled session");
  expect(title("first line\nsecond line")).toBe("first line");
  expect(title(`${"a".repeat(50)} ${"b".repeat(20)}`)).toBe(`${"a".repeat(50)}…`);
  expect(title("x".repeat(70))).toBe(`${"x".repeat(59)}…`);
});

test("summary keeps the last 40 messages in order, skips empty text and truncates", () => {
  const messages = Array.from({ length: 42 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: [{ text: `item-${i}` }] }));
  const summary = localCompactionSummary(messages);
  expect(summary).not.toContain("item-0\n");
  expect(summary).not.toContain("item-1\n");
  expect(summary.split("\n").slice(1)).toEqual(messages.slice(-40).map((message) => `${message.role === "user" ? "User" : "Assistant"}: ${message.content[0]?.text}`));
  expect(localCompactionSummary([{ role: "user", content: [{ text: "x".repeat(600) }] }, { role: "assistant", content: [] }]).split("\n")).toEqual([
    "Compacting does not shrink Antigravity's own context. This summary lists the visible messages.",
    `User: ${"x".repeat(500)}`,
  ]);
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
